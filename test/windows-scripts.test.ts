import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = process.cwd();

test(
  'portable start.ps1 handles codex login status stderr without crashing under PowerShell 5.1',
  { skip: process.platform !== 'win32' },
  async (context) => {
    const stage = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-ps-test-'));
    context.after(() => rm(stage, { recursive: true, force: true }));

    const toolsDir = path.join(stage, 'tools');
    const runtimeDir = path.join(stage, 'runtime');
    const codexBinDir = path.join(stage, 'app', 'node_modules', '@openai', 'codex', 'bin');
    const distSrcDir = path.join(stage, 'app', 'dist', 'src');
    await mkdir(toolsDir, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });
    await mkdir(codexBinDir, { recursive: true });
    await mkdir(distSrcDir, { recursive: true });

    const stagedStartPs1 = path.join(toolsDir, 'start.ps1');
    await copyFile(
      path.join(REPO_ROOT, 'packaging', 'windows', 'tools', 'start.ps1'),
      stagedStartPs1,
    );
    await copyFile(process.execPath, path.join(runtimeDir, 'node.exe'));
    await writeFile(
      path.join(stage, 'app', 'package.json'),
      JSON.stringify({ name: 'codex-bridge-test-stage', private: true, type: 'module' }),
      'utf8',
    );
    await writeFile(
      path.join(codexBinDir, 'codex.js'),
      [
        "import { appendFileSync } from 'node:fs';",
        'const args = process.argv.slice(2);',
        "appendFileSync(process.env.TEST_LOG_FILE, args.join(' ') + '\\n', 'utf8');",
        "if (args[0] === 'login' && args[1] === 'status') {",
        "  if (process.env.TEST_MODE === 'logged_out') {",
        "    console.error('Not logged in');",
        '    process.exit(1);',
        '  }',
        "  console.error('WARNING: failed to clean up stale arg0 temp dirs');",
        "  console.error('Logged in using ChatGPT');",
        '  process.exit(0);',
        '}',
        "if (args[0] === 'login') {",
        "  console.error('Login completed');",
        '  process.exit(0);',
        '}',
        'process.exit(0);',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      path.join(distSrcDir, 'main.js'),
      [
        "import { appendFileSync } from 'node:fs';",
        "appendFileSync(process.env.TEST_LOG_FILE, 'MAIN_STARTED\\n', 'utf8');",
      ].join('\n'),
      'utf8',
    );

    const logFile = path.join(stage, 'invocations.log');
    const baseEnv = { ...process.env };
    delete baseEnv.CODEX_BRIDGE_HOME;
    delete baseEnv.CODEX_TRANSLATOR_HOME;
    baseEnv.CODEX_BRIDGE_HOST = '127.0.0.1';
    baseEnv.CODEX_BRIDGE_PORT = '8765';
    baseEnv.TEST_LOG_FILE = logFile;

    await writeFile(logFile, '', 'utf8');
    const loggedOutResult = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', stagedStartPs1],
      {
        env: { ...baseEnv, TEST_MODE: 'logged_out' },
        encoding: 'utf8',
      },
    );
    assert.equal(
      loggedOutResult.status,
      0,
      `logged_out failed: ${loggedOutResult.stdout}\n${loggedOutResult.stderr}`,
    );
    const loggedOutLines = (await readFile(logFile, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    assert.deepEqual(loggedOutLines, ['login status', 'login', 'MAIN_STARTED']);

    await writeFile(logFile, '', 'utf8');
    const loggedInResult = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', stagedStartPs1],
      {
        env: { ...baseEnv, TEST_MODE: 'logged_in_stderr' },
        encoding: 'utf8',
      },
    );
    assert.equal(
      loggedInResult.status,
      0,
      `logged_in_stderr failed: ${loggedInResult.stdout}\n${loggedInResult.stderr}`,
    );
    const loggedInLines = (await readFile(logFile, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    assert.deepEqual(loggedInLines, ['login status', 'MAIN_STARTED']);
  },
);

test(
  'build-release.ps1 guards git rev-parse stderr and multiline codex version checks',
  { skip: process.platform !== 'win32' },
  async (context) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-release-ps-test-'));
    context.after(() => rm(tempDir, { recursive: true, force: true }));

    const scriptFiles = [
      path.join(REPO_ROOT, 'scripts', 'build-release.ps1'),
      path.join(REPO_ROOT, 'scripts', 'start.ps1'),
      path.join(REPO_ROOT, 'scripts', 'test-request.ps1'),
      path.join(REPO_ROOT, 'packaging', 'windows', 'tools', 'start.ps1'),
      path.join(REPO_ROOT, 'packaging', 'windows', 'tools', 'login.ps1'),
      path.join(REPO_ROOT, 'packaging', 'windows', 'tools', 'copy-local-token.ps1'),
    ];
    for (const file of scriptFiles) {
      const bytes = await readFile(file);
      const hasNonAscii = bytes.some((byte) => byte > 0x7f);
      if (hasNonAscii) {
        const hasUtf8Bom =
          bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
        assert.ok(
          hasUtf8Bom,
          `${file} contains non-ASCII characters and must include a UTF-8 BOM for PowerShell 5.1`,
        );
      }
    }
    const astCheck = [
      '$ErrorActionPreference = "Stop"',
      ...scriptFiles.map((file) => {
        const escaped = file.replace(/'/g, "''");
        return [
          `$tokens = $null; $errors = $null`,
          `[void][System.Management.Automation.Language.Parser]::ParseFile('${escaped}', [ref]$tokens, [ref]$errors)`,
          `if ($errors.Count -gt 0) { throw "Parse error in ${escaped}: $($errors[0].Message)" }`,
        ].join('\n');
      }),
    ].join('\n');
    const astRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', astCheck],
      { encoding: 'utf8' },
    );
    assert.equal(astRun.status, 0, astRun.stderr || astRun.stdout);

    const buildReleaseSource = await readFile(
      path.join(REPO_ROOT, 'scripts', 'build-release.ps1'),
      'utf8',
    );
    const lines = buildReleaseSource.split(/\r?\n/);
    const commitStart =
      lines.findIndex((line) => line.includes('OpenAI-Codex-Apache-2.0.txt')) + 1;
    const commitEnd = lines.findIndex((line) => line.includes('$manifest = [ordered]@{'));
    assert.ok(commitStart > 0 && commitEnd > commitStart, 'failed to locate commit block');
    const commitBlock = lines.slice(commitStart, commitEnd).join('\n');

    const versionStart =
      lines.findIndex((line) => line.includes('$bundledCodex =')) + 1;
    const versionEnd = lines.findIndex((line) => line.includes('Push-Location -LiteralPath $packageRoot'));
    assert.ok(versionStart > 0 && versionEnd > versionStart, 'failed to locate version check block');
    const versionBlock = lines.slice(versionStart, versionEnd).join('\n');

    const fakeCodex = path.join(tempDir, 'fake-codex.mjs');
    await writeFile(
      fakeCodex,
      [
        "console.log('WARNING: failed to clean up stale arg0 temp dirs');",
        "console.log('codex-cli 0.179.0');",
      ].join('\n'),
      'utf8',
    );

    const commitScript = path.join(tempDir, 'check-commit.ps1');
    await writeFile(
      commitScript,
      [
        '$ErrorActionPreference = "Stop"',
        `Set-Location -LiteralPath '${tempDir.replace(/'/g, "''")}'`,
        commitBlock,
        'if ($commit -ne "") { throw "Expected empty commit outside git repo, got: $commit" }',
      ].join('\n'),
      'utf8',
    );
    const commitRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', commitScript],
      { encoding: 'utf8' },
    );
    assert.equal(
      commitRun.status,
      0,
      `commit snippet failed outside git repo:\n${commitRun.stdout}\n${commitRun.stderr}`,
    );

    const versionScript = path.join(tempDir, 'check-version.ps1');
    await writeFile(
      versionScript,
      [
        '$ErrorActionPreference = "Stop"',
        `$bundledNode = '${process.execPath.replace(/'/g, "''")}'`,
        `$bundledCodex = '${fakeCodex.replace(/'/g, "''")}'`,
        '$packageJson = [pscustomobject]@{ dependencies = [pscustomobject]@{ "@openai/codex" = "0.179.0" } }',
        versionBlock,
      ].join('\n'),
      'utf8',
    );
    const versionRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', versionScript],
      { encoding: 'utf8' },
    );
    assert.equal(
      versionRun.status,
      0,
      `version snippet failed on multiline output:\n${versionRun.stdout}\n${versionRun.stderr}`,
    );
  },
);

async function listFilesRelative(baseDir: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(baseDir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}\\${entry.name}` : entry.name;
    const full = path.join(baseDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listFilesRelative(full, relative)));
    } else if (entry.isFile()) {
      results.push(relative);
    }
  }
  return results.sort();
}

test(
  'PowerShell scripts and config.example.ps1 parse with zero syntax errors',
  { skip: process.platform !== 'win32' },
  async () => {
    const toolsDir = path.join(REPO_ROOT, 'packaging', 'windows', 'tools');
    const toolScripts = (await readdir(toolsDir))
      .filter((name) => name.toLowerCase().endsWith('.ps1'))
      .sort()
      .map((name) => path.join(toolsDir, name));
    assert.ok(toolScripts.length > 0, 'expected at least one script in packaging/windows/tools');

    const filesToParse = [
      path.join(REPO_ROOT, 'scripts', 'build-release.ps1'),
      ...toolScripts,
      path.join(REPO_ROOT, 'config.example.ps1'),
    ];

    const parseCommand = [
      '$ErrorActionPreference = "Stop"',
      ...filesToParse.map((file) => {
        const escaped = file.replace(/'/g, "''");
        return [
          '$tokens = $null; $errors = $null',
          `[void][System.Management.Automation.Language.Parser]::ParseFile('${escaped}', [ref]$tokens, [ref]$errors)`,
          `if ($errors.Count -gt 0) { throw "Parse error in ${escaped}: $($errors[0].Message)" }`,
        ].join('\n');
      }),
    ].join('\n');

    const parseRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', parseCommand],
      { encoding: 'utf8' },
    );
    assert.equal(parseRun.status, 0, parseRun.stderr || parseRun.stdout);
  },
);

test(
  'build-release.ps1 enforces git stderr safety, reparse-point, artifact, allowlist, and NOTICE guards',
  { skip: process.platform !== 'win32' },
  async (context) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-guards-test-'));
    context.after(() => rm(tempDir, { recursive: true, force: true }));

    const buildReleasePath = path.join(REPO_ROOT, 'scripts', 'build-release.ps1');
    const buildReleaseSource = await readFile(buildReleasePath, 'utf8');

    // Verify clean-tree & ignored src/ checks, no wildcard packaging copy, and NOTICE copy
    assert.match(buildReleaseSource, /status.*--porcelain=v1.*--untracked-files=all/);
    assert.match(buildReleaseSource, /ls-files.*--others.*--ignored.*--exclude-standard.*src/);
    assert.doesNotMatch(
      buildReleaseSource,
      /Get-ChildItem\s+-LiteralPath\s+\(Join-Path\s+\$root\s+"packaging\\windows"\)/,
    );
    assert.match(
      buildReleaseSource,
      /third_party_licenses\\openai-codex-NOTICE\.txt.*OpenAI-Codex-NOTICE\.txt/,
    );
    const noticeText = await readFile(
      path.join(REPO_ROOT, 'third_party_licenses', 'openai-codex-NOTICE.txt'),
      'utf8',
    );
    assert.match(noticeText, /OpenAI Codex/);

    // Verify explicit packaging/windows allowlist matches actual files on disk
    const allowlistMatch = buildReleaseSource.match(/\$portableFiles\s*=\s*@\(([\s\S]*?)\)/);
    assert.ok(allowlistMatch?.[1], 'expected explicit $portableFiles allowlist');
    const allowlistEntries = Array.from(allowlistMatch[1].matchAll(/"([^"]+)"/g))
      .map((match) => match[1] ?? '')
      .filter(Boolean)
      .sort();
    const actualPackagingFiles = await listFilesRelative(
      path.join(REPO_ROOT, 'packaging', 'windows'),
    );
    assert.deepEqual(allowlistEntries, actualPackagingFiles);

    // Execute extracted PowerShell guard functions from build-release.ps1
    const guardHarness = path.join(tempDir, 'run-guards.ps1');
    const escapedBuildRelease = buildReleasePath.replace(/'/g, "''");
    const escapedTempDir = tempDir.replace(/'/g, "''");

    await writeFile(
      guardHarness,
      [
        '$ErrorActionPreference = "Stop"',
        `$tokens = $null; $errors = $null`,
        `$ast = [System.Management.Automation.Language.Parser]::ParseFile('${escapedBuildRelease}', [ref]$tokens, [ref]$errors)`,
        'if ($errors.Count -gt 0) { throw "Parse error: $($errors[0].Message)" }',
        '$needed = @("Invoke-GitCommand", "Assert-NoReparsePoints", "Remove-SafeReleaseItem", "Assert-NoForbiddenReleaseArtifacts")',
        'foreach ($fnName in $needed) {',
        '  $fnAst = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true) | Select-Object -First 1',
        '  if ($null -eq $fnAst) { throw "Missing function $fnName in build-release.ps1" }',
        '  Invoke-Expression $fnAst.Extent.Text',
        '}',
        `$root = '${escapedTempDir}'`,
        '',
        '# 1. PS 5.1-safe git stderr handling outside a Git repository',
        'Push-Location -LiteralPath $root',
        'try {',
        '  $gitResult = Invoke-GitCommand -Arguments @("rev-parse", "--show-toplevel")',
        '  if ($gitResult.ExitCode -eq 0) { throw "Expected non-zero exit code outside git repo" }',
        '  if ($ErrorActionPreference -ne "Stop") { throw "ErrorActionPreference was not restored to Stop" }',
        '} finally {',
        '  Pop-Location',
        '}',
        '',
        '# 2. Reparse-point rejection via directory junction',
        '$cleanDir = Join-Path $root "clean-tree"',
        '$outsideTarget = Join-Path $root "junction-target"',
        '$sentinelFile = Join-Path $outsideTarget "keep.txt"',
        'New-Item -ItemType Directory -Path $cleanDir, $outsideTarget -Force | Out-Null',
        'Set-Content -LiteralPath $sentinelFile -Value "safe" -Encoding Ascii',
        'Assert-NoReparsePoints -Path $cleanDir -Boundary $root -InspectDescendants',
        '$dirtyDir = Join-Path $root "tree-with-junction"',
        'New-Item -ItemType Directory -Path $dirtyDir -Force | Out-Null',
        '$junctionPath = Join-Path $dirtyDir "linked"',
        '& cmd.exe /c mklink /J "$junctionPath" "$outsideTarget" >$null',
        'if ($LASTEXITCODE -ne 0) { throw "Failed to create test directory junction" }',
        '$reparseRejected = $false',
        'try {',
        '  Assert-NoReparsePoints -Path $dirtyDir -Boundary $root -InspectDescendants',
        '} catch {',
        '  if ($_.Exception.Message -match "reparse point") { $reparseRejected = $true } else { throw }',
        '}',
        'if (-not $reparseRejected) { throw "Assert-NoReparsePoints failed to reject junction" }',
        '$removeRejected = $false',
        'try {',
        '  Remove-SafeReleaseItem -Path $dirtyDir -AllowedParent $root',
        '} catch {',
        '  if ($_.Exception.Message -match "reparse point") { $removeRejected = $true } else { throw }',
        '}',
        'if (-not $removeRejected) { throw "Remove-SafeReleaseItem failed to reject junction" }',
        'if (-not (Test-Path -LiteralPath $sentinelFile -PathType Leaf)) { throw "Junction target was unexpectedly removed" }',
        '& cmd.exe /c rmdir "$junctionPath" >$null',
        '',
        '# 3. Forbidden artifact scan',
        '$stageOk = Join-Path $root "stage-ok"',
        'New-Item -ItemType Directory -Path $stageOk -Force | Out-Null',
        'Set-Content -LiteralPath (Join-Path $stageOk "config.example.ps1") -Value "# ok" -Encoding Ascii',
        'Assert-NoForbiddenReleaseArtifacts -Path $stageOk',
        '$forbiddenCases = @(',
        '  @{ Kind = "file"; Rel = "auth.json" },',
        '  @{ Kind = "file"; Rel = "config.ps1" },',
        '  @{ Kind = "file"; Rel = "token.txt" },',
        '  @{ Kind = "file"; Rel = "translations.jsonl" },',
        '  @{ Kind = "file"; Rel = ".env" },',
        '  @{ Kind = "file"; Rel = ".env.local" },',
        '  @{ Kind = "file"; Rel = "sub\\debug.log" },',
        '  @{ Kind = "file"; Rel = "sub\\secret.pem" },',
        '  @{ Kind = "dir";  Rel = ".codex" },',
        '  @{ Kind = "dir";  Rel = ".codex-remote-attachments" },',
        '  @{ Kind = "dir";  Rel = "data" }',
        ')',
        'for ($i = 0; $i -lt $forbiddenCases.Count; $i++) {',
        '  $case = $forbiddenCases[$i]',
        '  $caseDir = Join-Path $root "stage-bad-$i"',
        '  $itemPath = Join-Path $caseDir $case.Rel',
        '  if ($case.Kind -eq "dir") {',
        '    New-Item -ItemType Directory -Path $itemPath -Force | Out-Null',
        '  } else {',
        '    New-Item -ItemType Directory -Path (Split-Path -Parent $itemPath) -Force | Out-Null',
        '    Set-Content -LiteralPath $itemPath -Value "bad" -Encoding Ascii',
        '  }',
        '  $rejected = $false',
        '  try {',
        '    Assert-NoForbiddenReleaseArtifacts -Path $caseDir',
        '  } catch {',
        '    if ($_.Exception.Message -match "Forbidden") { $rejected = $true } else { throw }',
        '  }',
        '  if (-not $rejected) { throw "Failed to reject forbidden artifact: $($case.Rel)" }',
        '}',
      ].join('\n'),
      'utf8',
    );

    const guardRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', guardHarness],
      { encoding: 'utf8' },
    );
    assert.equal(
      guardRun.status,
      0,
      `build-release.ps1 guard tests failed:\n${guardRun.stdout}\n${guardRun.stderr}`,
    );
  },
);

test(
  'portable tool scripts begin with UTF-8 BOM and pass Windows PowerShell 5.1 AST parsing',
  { skip: process.platform !== 'win32' },
  async () => {
    const toolScripts = [
      path.join(REPO_ROOT, 'packaging', 'windows', 'tools', 'start.ps1'),
      path.join(REPO_ROOT, 'packaging', 'windows', 'tools', 'copy-local-token.ps1'),
      path.join(REPO_ROOT, 'packaging', 'windows', 'tools', 'login.ps1'),
    ];

    for (const file of toolScripts) {
      const bytes = await readFile(file);
      assert.ok(
        bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
        `${file} must begin with a UTF-8 BOM (0xEF 0xBB 0xBF) for PowerShell 5.1`,
      );
    }

    const buildReleaseBytes = await readFile(
      path.join(REPO_ROOT, 'scripts', 'build-release.ps1'),
    );
    assert.ok(
      !(
        buildReleaseBytes.length >= 3 &&
        buildReleaseBytes[0] === 0xef &&
        buildReleaseBytes[1] === 0xbb &&
        buildReleaseBytes[2] === 0xbf
      ),
      'scripts/build-release.ps1 must remain UTF-8 without BOM',
    );

    const astCheck = [
      '$ErrorActionPreference = "Stop"',
      ...toolScripts.map((file) => {
        const escaped = file.replace(/'/g, "''");
        return [
          '$tokens = $null; $errors = $null',
          `[void][System.Management.Automation.Language.Parser]::ParseFile('${escaped}', [ref]$tokens, [ref]$errors)`,
          `if ($errors.Count -gt 0) { throw "Parse error in ${escaped}: $($errors[0].Message)" }`,
        ].join('\n');
      }),
    ].join('\n');
    const astRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', astCheck],
      { encoding: 'utf8' },
    );
    assert.equal(astRun.status, 0, astRun.stderr || astRun.stdout);
  },
);

test(
  'portable start.ps1 and copy-local-token.ps1 ignore whitespace-only env vars and resolve relative paths against root',
  { skip: process.platform !== 'win32' },
  async (context) => {
    const stage = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-ps-rel-stage-'));
    const otherCwd = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-ps-rel-cwd-'));
    context.after(() => rm(stage, { recursive: true, force: true }));
    context.after(() => rm(otherCwd, { recursive: true, force: true }));

    const toolsDir = path.join(stage, 'tools');
    const runtimeDir = path.join(stage, 'runtime');
    const codexBinDir = path.join(stage, 'app', 'node_modules', '@openai', 'codex', 'bin');
    const distSrcDir = path.join(stage, 'app', 'dist', 'src');
    const defaultDataDir = path.join(stage, 'data');
    const relativeDataDir = path.join(stage, 'custom-data');
    const decoyDataDir = path.join(otherCwd, 'custom-data');

    await mkdir(toolsDir, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });
    await mkdir(codexBinDir, { recursive: true });
    await mkdir(distSrcDir, { recursive: true });
    await mkdir(defaultDataDir, { recursive: true });
    await mkdir(relativeDataDir, { recursive: true });
    await mkdir(decoyDataDir, { recursive: true });

    const stagedStartPs1 = path.join(toolsDir, 'start.ps1');
    const stagedCopyPs1 = path.join(toolsDir, 'copy-local-token.ps1');
    await copyFile(
      path.join(REPO_ROOT, 'packaging', 'windows', 'tools', 'start.ps1'),
      stagedStartPs1,
    );
    await copyFile(
      path.join(REPO_ROOT, 'packaging', 'windows', 'tools', 'copy-local-token.ps1'),
      stagedCopyPs1,
    );
    await copyFile(process.execPath, path.join(runtimeDir, 'node.exe'));
    await writeFile(
      path.join(stage, 'app', 'package.json'),
      JSON.stringify({ name: 'codex-bridge-rel-test', private: true, type: 'module' }),
      'utf8',
    );
    await writeFile(
      path.join(codexBinDir, 'codex.js'),
      'process.exit(0);\n',
      'utf8',
    );
    await writeFile(
      path.join(distSrcDir, 'main.js'),
      [
        "import { writeFileSync } from 'node:fs';",
        "import path from 'node:path';",
        'writeFileSync(',
        '  process.env.TEST_RESULT_FILE,',
        '  JSON.stringify({',
        '    cwd: process.cwd(),',
        "    home: process.env.CODEX_BRIDGE_HOME ?? '',",
        "    resolvedDataDir: path.resolve(process.env.CODEX_BRIDGE_DATA_DIR || ''),",
        '  }),',
        "  'utf8',",
        ');',
      ].join('\n'),
      'utf8',
    );

    const defaultToken = 'default-data-token-0123456789abcdef';
    const relativeToken = 'relative-data-token-0123456789abcdef';
    await writeFile(path.join(defaultDataDir, 'token.txt'), `${defaultToken}\n`, 'utf8');
    await writeFile(path.join(relativeDataDir, 'token.txt'), `${relativeToken}\n`, 'utf8');
    await writeFile(path.join(decoyDataDir, 'token.txt'), 'decoy-cwd-token-0123456789abcdef\n', 'utf8');

    const cleanEnv = (): NodeJS.ProcessEnv => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const key of [
        'CODEX_BRIDGE_HOME',
        'CODEX_TRANSLATOR_HOME',
        'CODEX_BRIDGE_DATA_DIR',
        'CODEX_TRANSLATOR_DATA_DIR',
        'CODEX_BRIDGE_HOST',
        'CODEX_TRANSLATOR_HOST',
        'CODEX_BRIDGE_PORT',
        'CODEX_TRANSLATOR_PORT',
        'CODEX_BRIDGE_TOKEN',
        'CODEX_TRANSLATOR_TOKEN',
      ]) {
        delete env[key];
      }
      return env;
    };

    // 1. start.ps1 invoked from a different working directory ignores whitespace-only host/port/home
    //    and aligns Node's cwd to $root so relative CODEX_BRIDGE_DATA_DIR resolves against $root.
    const startResultFile = path.join(stage, 'start-result.json');
    const startRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', stagedStartPs1],
      {
        cwd: otherCwd,
        env: {
          ...cleanEnv(),
          CODEX_BRIDGE_HOME: '   ',
          CODEX_BRIDGE_HOST: '   ',
          CODEX_BRIDGE_PORT: ' \t ',
          CODEX_BRIDGE_DATA_DIR: 'custom-data',
          TEST_RESULT_FILE: startResultFile,
        },
        encoding: 'utf8',
      },
    );
    assert.equal(
      startRun.status,
      0,
      `start.ps1 failed with whitespace/relative env:\n${startRun.stdout}\n${startRun.stderr}`,
    );
    assert.match(startRun.stdout, /http:\/\/127\.0\.0\.1:8765\/v1/);
    const startObserved = JSON.parse(await readFile(startResultFile, 'utf8')) as {
      cwd: string;
      home: string;
      resolvedDataDir: string;
    };
    const canonicalLower = (value: string) => realpathSync.native(value).toLowerCase();
    assert.equal(canonicalLower(startObserved.cwd), canonicalLower(stage));
    assert.equal(canonicalLower(startObserved.home), canonicalLower(stage));
    assert.equal(
      canonicalLower(startObserved.resolvedDataDir),
      canonicalLower(relativeDataDir),
    );

    // Non-destructive wrapper for copy-local-token.ps1 (captures Set-Clipboard without touching user clipboard)
    const copyWrapper = path.join(otherCwd, 'run-copy-token.ps1');
    const clipboardCaptureFile = path.join(otherCwd, 'clipboard.txt');
    const escapedCopyPs1 = stagedCopyPs1.replace(/'/g, "''");
    await writeFile(
      copyWrapper,
      [
        '$ErrorActionPreference = "Stop"',
        'function Set-Clipboard {',
        '  param([Parameter(ValueFromPipeline = $true)][string]$Value)',
        '  process {',
        '    [System.IO.File]::WriteAllText($env:TEST_CLIPBOARD_FILE, $Value, [System.Text.UTF8Encoding]::new($false))',
        '  }',
        '}',
        'function Read-Host {',
        '  param([string]$Prompt)',
        '  return ""',
        '}',
        `. '${escapedCopyPs1}'`,
      ].join('\n'),
      'utf8',
    );

    // 2. copy-local-token.ps1 ignores whitespace-only env vars and falls back to $root\data\token.txt
    const copyWhitespaceRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', copyWrapper],
      {
        cwd: otherCwd,
        env: {
          ...cleanEnv(),
          CODEX_BRIDGE_HOME: '   ',
          CODEX_BRIDGE_DATA_DIR: '   ',
          CODEX_BRIDGE_HOST: '   ',
          CODEX_BRIDGE_PORT: '   ',
          CODEX_BRIDGE_TOKEN: '   ',
          TEST_CLIPBOARD_FILE: clipboardCaptureFile,
        },
        encoding: 'utf8',
      },
    );
    assert.equal(
      copyWhitespaceRun.status,
      0,
      `copy-local-token.ps1 failed on whitespace-only env:\n${copyWhitespaceRun.stdout}\n${copyWhitespaceRun.stderr}`,
    );
    assert.equal(await readFile(clipboardCaptureFile, 'utf8'), defaultToken);
    assert.match(copyWhitespaceRun.stdout, /http:\/\/127\.0\.0\.1:8765\/v1/);

    // 3. copy-local-token.ps1 resolves relative CODEX_BRIDGE_DATA_DIR against $root, not caller cwd
    const copyRelativeRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', copyWrapper],
      {
        cwd: otherCwd,
        env: {
          ...cleanEnv(),
          CODEX_BRIDGE_DATA_DIR: 'custom-data',
          CODEX_BRIDGE_HOST: '  localhost  ',
          CODEX_BRIDGE_PORT: ' 9123 ',
          TEST_CLIPBOARD_FILE: clipboardCaptureFile,
        },
        encoding: 'utf8',
      },
    );
    assert.equal(
      copyRelativeRun.status,
      0,
      `copy-local-token.ps1 failed on relative CODEX_BRIDGE_DATA_DIR:\n${copyRelativeRun.stdout}\n${copyRelativeRun.stderr}`,
    );
    assert.equal(await readFile(clipboardCaptureFile, 'utf8'), relativeToken);
    assert.match(copyRelativeRun.stdout, /http:\/\/localhost:9123\/v1/);
  },
);

test(
  'build-release.ps1 writes BOM-free UTF-8 RELEASE-MANIFEST.json parseable by Node.js JSON.parse',
  { skip: process.platform !== 'win32' },
  async (context) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-manifest-ps-test-'));
    context.after(() => rm(tempDir, { recursive: true, force: true }));

    const buildReleaseSource = await readFile(
      path.join(REPO_ROOT, 'scripts', 'build-release.ps1'),
      'utf8',
    );

    // Source guard: must use WriteAllText with BOM-free UTF8Encoding, never Set-Content -Encoding UTF8
    assert.doesNotMatch(
      buildReleaseSource,
      /Set-Content[^\r\n]*RELEASE-MANIFEST\.json/,
    );
    assert.match(
      buildReleaseSource,
      /\[System\.IO\.File\]::WriteAllText\(\s*\(Join-Path \$packageRoot "RELEASE-MANIFEST\.json"\),\s*\(\$manifest \| ConvertTo-Json\),\s*\[System\.Text\.UTF8Encoding\]::new\(\$false\)\s*\)/,
    );

    // Execute the exact manifest-writing snippet from build-release.ps1 under PowerShell 5.1
    const lines = buildReleaseSource.split(/\r?\n/);
    const manifestStart = lines.findIndex((line) => line.includes('$manifest = [ordered]@{'));
    const manifestEnd = lines.findIndex((line) => line.includes('$bundledNode ='));
    assert.ok(
      manifestStart >= 0 && manifestEnd > manifestStart,
      'failed to locate manifest block in scripts/build-release.ps1',
    );
    const manifestBlock = lines.slice(manifestStart, manifestEnd).join('\n');

    const manifestScript = path.join(tempDir, 'write-manifest.ps1');
    await writeFile(
      manifestScript,
      [
        '$ErrorActionPreference = "Stop"',
        `$packageRoot = '${tempDir.replace(/'/g, "''")}'`,
        '$releaseVersion = "1.0.0"',
        '$nodeVersion = "24.0.0"',
        '$packageJson = [pscustomobject]@{ dependencies = [pscustomobject]@{ "@openai/codex" = "0.179.0" } }',
        '$commit = "deadbeef"',
        manifestBlock,
      ].join('\n'),
      'utf8',
    );

    const manifestRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', manifestScript],
      { encoding: 'utf8' },
    );
    assert.equal(
      manifestRun.status,
      0,
      `manifest snippet failed:\n${manifestRun.stdout}\n${manifestRun.stderr}`,
    );

    const manifestBytes = await readFile(path.join(tempDir, 'RELEASE-MANIFEST.json'));
    assert.ok(
      !(
        manifestBytes.length >= 3 &&
        manifestBytes[0] === 0xef &&
        manifestBytes[1] === 0xbb &&
        manifestBytes[2] === 0xbf
      ),
      'RELEASE-MANIFEST.json must not start with a UTF-8 BOM',
    );
    const parsed = JSON.parse(manifestBytes.toString('utf8')) as {
      name: string;
      version: string;
      architecture: string;
      nodeVersion: string;
      codexVersion: string;
      commit: string;
      builtAtUtc: string;
    };
    assert.equal(parsed.name, 'Codex Bridge');
    assert.equal(parsed.version, '1.0.0');
    assert.equal(parsed.architecture, 'windows-x64');
    assert.equal(parsed.nodeVersion, '24.0.0');
    assert.equal(parsed.codexVersion, '0.179.0');
    assert.equal(parsed.commit, 'deadbeef');
    assert.ok(typeof parsed.builtAtUtc === 'string' && parsed.builtAtUtc.length > 0);
  },
);
