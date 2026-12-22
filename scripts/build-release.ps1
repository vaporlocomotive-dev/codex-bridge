[CmdletBinding()]
param(
    [string]$Version = ""
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

if ($env:OS -ne "Windows_NT") {
    throw "The Windows portable release must be built on Windows."
}
if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) {
    throw "node.exe was not found."
}
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
    throw "npm.cmd was not found."
}
if (-not (Get-Command git.exe -ErrorAction SilentlyContinue)) {
    throw "git.exe was not found."
}

function Invoke-GitCommand {
    param(
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )

    $previousErrorAction = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $output = @(& git.exe -c core.excludesFile=/dev/null @Arguments 2>$null)
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousErrorAction
    }
    return [pscustomobject]@{
        ExitCode = $exitCode
        Output = $output
    }
}

$repoRootResult = Invoke-GitCommand -Arguments @("rev-parse", "--show-toplevel")
$repositoryRootText = ($repoRootResult.Output -join "`n").Trim()
if ($repoRootResult.ExitCode -ne 0 -or -not $repositoryRootText) {
    throw "The release must be built from a Git working tree."
}
$repositoryRoot = [IO.Path]::GetFullPath($repositoryRootText)
if (-not $repositoryRoot.Equals([IO.Path]::GetFullPath($root), [StringComparison]::OrdinalIgnoreCase)) {
    throw "The release script must run from the repository root."
}

$statusResult = Invoke-GitCommand -Arguments @("status", "--porcelain=v1", "--untracked-files=all")
if ($statusResult.ExitCode -ne 0) {
    throw "Unable to inspect the Git working tree."
}
$workingTreeChanges = @($statusResult.Output | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
if ($workingTreeChanges.Count -ne 0) {
    throw "Refusing to build a release from a dirty working tree. Commit or remove all non-ignored changes first."
}

$ignoredSourceResult = Invoke-GitCommand -Arguments @("ls-files", "--others", "--ignored", "--exclude-standard", "--", "src")
if ($ignoredSourceResult.ExitCode -ne 0) {
    throw "Unable to inspect ignored TypeScript source files."
}
$ignoredSourceFiles = @($ignoredSourceResult.Output | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
if ($ignoredSourceFiles.Count -ne 0) {
    throw "Refusing to build a release while ignored files or directories exist under src."
}

$packageJson = Get-Content -LiteralPath (Join-Path $root "package.json") -Raw | ConvertFrom-Json
$packageVersion = [string]$packageJson.version
if ($packageVersion -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') {
    throw "Invalid package version format in package.json: $packageVersion"
}
$releaseVersion = if ($Version) { $Version.TrimStart("v") } else { $packageVersion }
if ($releaseVersion -ne $packageVersion) {
    throw "Release version $releaseVersion does not match package.json version $packageVersion."
}
$nodeArchitecture = (& node.exe -p "process.arch").Trim()
if ($nodeArchitecture -ne "x64") {
    throw "Only Windows x64 release builds are currently supported. Found: $nodeArchitecture"
}

function Assert-NoReparsePoints {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Boundary,
        [switch]$InspectDescendants
    )

    $fullPath = [IO.Path]::GetFullPath($Path).TrimEnd("\")
    $fullBoundary = [IO.Path]::GetFullPath($Boundary).TrimEnd("\")
    $boundaryPrefix = $fullBoundary + "\"
    if (-not $fullPath.Equals($fullBoundary, [StringComparison]::OrdinalIgnoreCase) -and
        -not $fullPath.StartsWith($boundaryPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to inspect a path outside ${boundaryPrefix}: $fullPath"
    }

    $current = $fullPath
    while (-not $current.Equals($fullBoundary, [StringComparison]::OrdinalIgnoreCase)) {
        $item = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
        if ($null -ne $item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Refusing to operate through a reparse point: $current"
        }
        $parent = [IO.Directory]::GetParent($current)
        if ($null -eq $parent) {
            throw "Unable to prove that a path remains inside the release boundary: $fullPath"
        }
        $current = $parent.FullName.TrimEnd("\")
    }

    if (-not $InspectDescendants -or -not (Test-Path -LiteralPath $fullPath -PathType Container)) {
        return
    }

    $pending = New-Object System.Collections.Queue
    $pending.Enqueue($fullPath)
    while ($pending.Count -gt 0) {
        $directory = [string]$pending.Dequeue()
        foreach ($child in Get-ChildItem -LiteralPath $directory -Force) {
            if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "Refusing to operate on a tree containing a reparse point: $($child.FullName)"
            }
            if ($child.PSIsContainer) {
                $pending.Enqueue($child.FullName)
            }
        }
    }
}

function Reset-SafeDirectory {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$AllowedParent
    )
    $fullPath = [IO.Path]::GetFullPath($Path)
    $fullParent = [IO.Path]::GetFullPath($AllowedParent).TrimEnd("\") + "\"
    if (-not $fullPath.StartsWith($fullParent, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to reset a directory outside ${fullParent}: $fullPath"
    }
    Assert-NoReparsePoints -Path $AllowedParent -Boundary $root
    Assert-NoReparsePoints -Path $fullPath -Boundary $root -InspectDescendants
    if (Test-Path -LiteralPath $fullPath) {
        Remove-Item -LiteralPath $fullPath -Recurse -Force
    }
    New-Item -ItemType Directory -Path $fullPath -Force | Out-Null
    return $fullPath
}

function Remove-SafeReleaseItem {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$AllowedParent
    )

    $fullPath = [IO.Path]::GetFullPath($Path)
    $fullParent = [IO.Path]::GetFullPath($AllowedParent).TrimEnd("\") + "\"
    if (-not $fullPath.StartsWith($fullParent, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to remove an item outside ${fullParent}: $fullPath"
    }
    Assert-NoReparsePoints -Path $AllowedParent -Boundary $root
    Assert-NoReparsePoints -Path $fullPath -Boundary $root -InspectDescendants
    if (Test-Path -LiteralPath $fullPath) {
        Remove-Item -LiteralPath $fullPath -Recurse -Force
    }
}

function Assert-NoForbiddenReleaseArtifacts {
    param(
        [Parameter(Mandatory = $true)][string]$Path
    )

    $forbiddenFileNames = @("auth.json", "config.ps1", "token.txt", "translations.jsonl")
    $forbiddenExtensions = @(".key", ".log", ".p12", ".pem", ".pfx", ".tmp")
    $forbiddenArtifacts = @(
        Get-ChildItem -LiteralPath $Path -Recurse -Force | Where-Object {
            $name = $_.Name.ToLowerInvariant()
            if ($_.PSIsContainer) {
                $name -in @(".codex", ".codex-remote-attachments")
            } else {
                $name -in $forbiddenFileNames -or
                    $name -eq ".env" -or
                    $name -like ".env.*" -or
                    $_.Extension.ToLowerInvariant() -in $forbiddenExtensions
            }
        }
    )
    $runtimeData = Join-Path $Path "data"
    if (Test-Path -LiteralPath $runtimeData) {
        $forbiddenArtifacts += Get-Item -LiteralPath $runtimeData -Force
    }
    if ($forbiddenArtifacts.Count -ne 0) {
        $fullRoot = [IO.Path]::GetFullPath($Path).TrimEnd("\") + "\"
        $relativePaths = @(
            $forbiddenArtifacts | ForEach-Object {
                $_.FullName.Substring($fullRoot.Length)
            }
        )
        throw "Forbidden credential, cache, or temporary artifacts were staged: $($relativePaths -join ', ')"
    }
}

Assert-NoReparsePoints -Path (Join-Path $root "src") -Boundary $root -InspectDescendants

$distRoot = Join-Path $root "dist"
$compiledRoot = Reset-SafeDirectory -Path (Join-Path $distRoot "src") -AllowedParent $distRoot
Write-Host "Building TypeScript application..."
npm.cmd run build
if ($LASTEXITCODE -ne 0) {
    throw "npm run build failed with exit code $LASTEXITCODE."
}
if (-not (Test-Path -LiteralPath (Join-Path $compiledRoot "main.js") -PathType Leaf)) {
    throw "The TypeScript build did not produce dist\src\main.js."
}

$releaseRoot = Reset-SafeDirectory -Path (Join-Path $distRoot "release") -AllowedParent $distRoot
$stageRoot = Join-Path $releaseRoot "stage"
$packageRoot = Join-Path $stageRoot "CodexBridge"
$appRoot = Join-Path $packageRoot "app"
$runtimeRoot = Join-Path $packageRoot "runtime"
$licenseRoot = Join-Path $packageRoot "licenses"
New-Item -ItemType Directory -Path $appRoot, $runtimeRoot, $licenseRoot -Force | Out-Null

Copy-Item -LiteralPath (Join-Path $root "package.json") -Destination $appRoot
Copy-Item -LiteralPath (Join-Path $root "package-lock.json") -Destination $appRoot
New-Item -ItemType Directory -Path (Join-Path $appRoot "dist") -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $root "dist\src") -Destination (Join-Path $appRoot "dist\src") -Recurse

Write-Host "Installing production Codex runtime..."
npm.cmd ci --prefix $appRoot --omit=dev --ignore-scripts
if ($LASTEXITCODE -ne 0) {
    throw "Production dependency installation failed with exit code $LASTEXITCODE."
}

$nodeVersion = (& node.exe -p "process.versions.node").Trim()
if ($nodeVersion -notmatch '^\d+\.\d+\.\d+$') {
    throw "Invalid Node.js version string: $nodeVersion"
}
$nodeMajor = [int]($nodeVersion.Split('.')[0])
if ($nodeMajor -lt 24) {
    throw "Node.js 24 or newer is required to build a release. Found: $nodeVersion"
}
$nodeArchiveName = "node-v$nodeVersion-win-x64.zip"
$nodeBaseUrl = "https://nodejs.org/dist/v$nodeVersion"
$nodeArchive = Join-Path $releaseRoot $nodeArchiveName
$nodeChecksums = Join-Path $releaseRoot "SHASUMS256.txt"
$tlsProtocols = [Net.SecurityProtocolType]::Tls12
if ([Enum]::GetNames([Net.SecurityProtocolType]) -contains "Tls13") {
    $tlsProtocols = $tlsProtocols -bor [Net.SecurityProtocolType]::Tls13
}
[Net.ServicePointManager]::SecurityProtocol = $tlsProtocols
Write-Host "Downloading Node.js $nodeVersion portable runtime..."
Invoke-WebRequest -UseBasicParsing -Uri "$nodeBaseUrl/$nodeArchiveName" -OutFile $nodeArchive
Invoke-WebRequest -UseBasicParsing -Uri "$nodeBaseUrl/SHASUMS256.txt" -OutFile $nodeChecksums
$checksumLine = Get-Content -LiteralPath $nodeChecksums | Where-Object { $_ -match "^[0-9a-fA-F]{64}\s+\*?$([regex]::Escape($nodeArchiveName))$" } | Select-Object -First 1
if (-not $checksumLine) {
    throw "Node.js checksum was not found for $nodeArchiveName."
}
$expectedNodeHash = ($checksumLine -split "\s+")[0].ToLowerInvariant()
if ($expectedNodeHash -notmatch '^[0-9a-f]{64}$') {
    throw "Invalid Node.js SHA-256 checksum format."
}
$actualNodeHash = (Get-FileHash -LiteralPath $nodeArchive -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualNodeHash -ne $expectedNodeHash) {
    throw "Node.js archive checksum mismatch."
}

$nodeExtractRoot = Join-Path $releaseRoot "node-extracted"
Expand-Archive -LiteralPath $nodeArchive -DestinationPath $nodeExtractRoot -Force
$nodeDistribution = Get-ChildItem -LiteralPath $nodeExtractRoot -Directory | Select-Object -First 1
if (-not $nodeDistribution) {
    throw "The Node.js archive did not contain a distribution directory."
}
$nodeExtractPrefix = [IO.Path]::GetFullPath($nodeExtractRoot).TrimEnd("\") + "\"
$nodeDistributionFull = [IO.Path]::GetFullPath($nodeDistribution.FullName)
if (-not $nodeDistributionFull.StartsWith($nodeExtractPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Extracted Node.js directory escaped extraction root."
}
$extractedNodeExe = Join-Path $nodeDistributionFull "node.exe"
if (-not (Test-Path -LiteralPath $extractedNodeExe -PathType Leaf)) {
    throw "Extracted Node.js executable was not found."
}
Copy-Item -LiteralPath $extractedNodeExe -Destination $runtimeRoot
Copy-Item -LiteralPath (Join-Path $nodeDistributionFull "LICENSE") -Destination (Join-Path $licenseRoot "Node.js-LICENSE.txt")

$portableSourceRoot = Join-Path $root "packaging\windows"
$portableFiles = @(
    "Codex Login.cmd",
    "Copy Local API Key.cmd",
    "README-FIRST.ko.txt",
    "Start Codex Bridge.cmd",
    "tools\copy-local-token.ps1",
    "tools\login.ps1",
    "tools\start.ps1"
)
foreach ($relativePath in $portableFiles) {
    $sourcePath = Join-Path $portableSourceRoot $relativePath
    if (-not (Test-Path -LiteralPath $sourcePath -PathType Leaf)) {
        throw "Required portable release file is missing: $relativePath"
    }
    $destinationPath = Join-Path $packageRoot $relativePath
    New-Item -ItemType Directory -Path (Split-Path -Parent $destinationPath) -Force | Out-Null
    Copy-Item -LiteralPath $sourcePath -Destination $destinationPath
}
Copy-Item -LiteralPath (Join-Path $root "config.example.ps1") -Destination $packageRoot
Copy-Item -LiteralPath (Join-Path $root "LICENSE") -Destination $packageRoot
Copy-Item -LiteralPath (Join-Path $root "THIRD_PARTY_NOTICES.md") -Destination $packageRoot
Copy-Item -LiteralPath (Join-Path $root "third_party_licenses\openai-codex-NOTICE.txt") -Destination (Join-Path $licenseRoot "OpenAI-Codex-NOTICE.txt")
Copy-Item -LiteralPath (Join-Path $root "third_party_licenses\openai-codex-Apache-2.0.txt") -Destination (Join-Path $licenseRoot "OpenAI-Codex-Apache-2.0.txt")

$previousErrorAction = $ErrorActionPreference
$ErrorActionPreference = "Continue"
try {
    $commitOutput = & git.exe -c core.excludesFile=/dev/null rev-parse HEAD 2>$null
} finally {
    $ErrorActionPreference = $previousErrorAction
}
$commit = if ($LASTEXITCODE -eq 0 -and $commitOutput) {
    (@($commitOutput) -join "`n").Trim()
} else {
    ""
}
$manifest = [ordered]@{
    name = "Codex Bridge"
    version = $releaseVersion
    architecture = "windows-x64"
    nodeVersion = $nodeVersion
    codexVersion = [string]$packageJson.dependencies."@openai/codex"
    commit = $commit
    builtAtUtc = [DateTime]::UtcNow.ToString("o")
}
[System.IO.File]::WriteAllText(
    (Join-Path $packageRoot "RELEASE-MANIFEST.json"),
    ($manifest | ConvertTo-Json),
    [System.Text.UTF8Encoding]::new($false)
)

$bundledNode = Join-Path $runtimeRoot "node.exe"
$bundledCodex = Join-Path $appRoot "node_modules\@openai\codex\bin\codex.js"
$codexVersionOutput = & $bundledNode $bundledCodex --version
$codexVersionText = (@($codexVersionOutput) -join "`n").Trim()
if ($LASTEXITCODE -ne 0 -or $codexVersionText -notmatch [regex]::Escape([string]$packageJson.dependencies."@openai/codex")) {
    throw "Bundled Codex runtime verification failed: $codexVersionText"
}
Push-Location -LiteralPath $packageRoot
try {
    $importCheck = "await import('./app/dist/src/http-server.js'); await import('./app/dist/src/generation-service.js'); await import('./app/dist/src/translation-service.js');"
    & $bundledNode --input-type=module -e $importCheck
    if ($LASTEXITCODE -ne 0) {
        throw "Bundled application import verification failed with exit code $LASTEXITCODE."
    }
} finally {
    Pop-Location
}

Assert-NoReparsePoints -Path $packageRoot -Boundary $root -InspectDescendants
Assert-NoForbiddenReleaseArtifacts -Path $packageRoot

$zipName = "CodexBridge-v$releaseVersion-windows-x64.zip"
$zipPath = Join-Path $releaseRoot $zipName
Compress-Archive -LiteralPath $packageRoot -DestinationPath $zipPath -CompressionLevel Optimal
$zipHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
$checksumPath = "$zipPath.sha256"
Set-Content -LiteralPath $checksumPath -Value "$zipHash  $zipName" -Encoding Ascii

foreach ($cleanupPath in @($stageRoot, $nodeExtractRoot, $nodeArchive, $nodeChecksums)) {
    Remove-SafeReleaseItem -Path $cleanupPath -AllowedParent $releaseRoot
}

Write-Host "Release package created:" -ForegroundColor Green
Write-Host $zipPath
Write-Host "SHA-256: $zipHash"
