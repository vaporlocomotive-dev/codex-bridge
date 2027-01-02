import assert from 'node:assert/strict';
import test from 'node:test';
import { redactSensitiveText, sanitizePublicErrorMessage } from '../src/sanitize.js';

test('redactSensitiveText scrubs tokens, headers, JWTs, API keys, and control escapes', () => {
  const secret = 'local-secret-token-value';
  const raw =
    '\x1B[31mError\x1B[0m Authorization: Bearer super-secret-123\n' +
    'jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456 ' +
    'openai=sk-1234567890abcdef123456 github=ghp_1234567890123456789012 local=' +
    secret;

  const redacted = redactSensitiveText(raw, [secret]);
  assert.doesNotMatch(redacted, /\x1B/);
  assert.doesNotMatch(redacted, /super-secret-123/);
  assert.doesNotMatch(redacted, /eyJhbGciOi/);
  assert.doesNotMatch(redacted, /sk-1234567890/);
  assert.doesNotMatch(redacted, /ghp_1234567890/);
  assert.equal(redacted.includes(secret), false);
  assert.match(redacted, /Authorization: \[REDACTED\]/);
  assert.match(redacted, /\[REDACTED\]/);

  const multiline = redactSensitiveText('line1\nline2\tBearer secret123', [], {
    preserveNewlines: true,
  });
  assert.equal(multiline, 'line1\nline2\tBearer [REDACTED]');
});

test('sanitizePublicErrorMessage masks OS errors, paths, and stack traces while keeping safe messages', () => {
  const enoent = Object.assign(
    new Error("ENOENT: no such file or directory, open 'C:\\Users\\alice\\data\\token.txt'"),
    { code: 'ENOENT', syscall: 'open' },
  );
  assert.equal(sanitizePublicErrorMessage(enoent), 'Internal server error');

  const eacces = Object.assign(new Error('Permission denied /home/alice/secret'), {
    code: 'EACCES',
  });
  assert.equal(sanitizePublicErrorMessage(eacces), 'Internal server error');

  const pathAndStack = new Error(
    'Failed reading C:\\Users\\alice\\secret.txt and /home/alice/key and \\\\fileserver\\share\\doc\n    at Object.<anonymous> (C:\\repo\\src\\main.ts:10:5)',
  );
  const cleaned = sanitizePublicErrorMessage(pathAndStack, ['local-secret']);
  assert.doesNotMatch(cleaned, /alice|fileserver|main\.ts|at Object/);
  assert.match(cleaned, /\[path\]/);

  const urlError = new Error('Reachable at https://example.com/v1 not local-secret');
  const cleanedUrl = sanitizePublicErrorMessage(urlError, ['local-secret']);
  assert.match(cleanedUrl, /https:\/\/example\.com\/v1/);
  assert.equal(cleanedUrl.includes('local-secret'), false);

  for (const safe of [
    'synthetic generation failure',
    'Codex generation timed out',
    'Generation queue is full',
    'Run npm run codex:login before using Codex Bridge',
  ]) {
    assert.equal(sanitizePublicErrorMessage(new Error(safe)), safe);
  }
});

test('sanitizePublicErrorMessage avoids catastrophic backtracking on repeated newlines', () => {
  const repeatedCrlf = 'Invalid input:' + '\r\n'.repeat(100_000) + 'end';
  const startedAt = performance.now();
  const sanitized = sanitizePublicErrorMessage(new Error(repeatedCrlf));
  const elapsedMs = performance.now() - startedAt;

  assert.equal(sanitized, 'Invalid input: end');
  assert.ok(elapsedMs < 500, 'Expected linear-time sanitization, took ' + elapsedMs + 'ms');

  const withStack = new Error('Boom\r\n\tat fn (C:\\repo\\src\\main.ts:1:1)\r\n    at next');
  assert.equal(sanitizePublicErrorMessage(withStack), 'Boom');
});

test('redacts non-URL-safe Bearer tokens without cross-line Authorization over-redaction', () => {
  const nonUrlSafe = redactSensitiveText('Header Bearer abc!secret@123, ok');
  assert.equal(nonUrlSafe, 'Header Bearer [REDACTED], ok');
  assert.equal(nonUrlSafe.includes('abc!secret@123'), false);

  const crossLineAuth = redactSensitiveText('Authorization:\nNextLine stays visible', [], {
    preserveNewlines: true,
  });
  assert.equal(crossLineAuth, 'Authorization:\nNextLine stays visible');

  const sameLineAuth = redactSensitiveText('Authorization: Bearer abc!secret@123\nNextLine', [], {
    preserveNewlines: true,
  });
  assert.equal(sameLineAuth, 'Authorization: [REDACTED]\nNextLine');
});

test('redacts spaced Windows and UNC paths without swallowing prose and stays linear on 100k hostile input', () => {
  const spacedWindows = sanitizePublicErrorMessage(
    new Error(
      'Failed reading C:\\Users\\John Doe\\Documents\\codex-translater\\data\\token.txt because of policy',
    ),
  );
  assert.equal(spacedWindows, 'Failed reading [path] because of policy');
  assert.doesNotMatch(spacedWindows, /John|Doe|token\.txt/);

  const programFiles = sanitizePublicErrorMessage(
    new Error(
      'Spawned C:\\Program Files\\App\\bin\\node.exe and C:\\Program Files (x86)\\Tool\\run.exe cleanly',
    ),
  );
  assert.equal(programFiles, 'Spawned [path] and [path] cleanly');

  const forwardSlash = sanitizePublicErrorMessage(
    new Error('Read C:/Users/John Doe/Documents/token.txt then check https://example.com/v1'),
  );
  assert.equal(forwardSlash, 'Read [path] then check https://example.com/v1');

  const spacedUnc = sanitizePublicErrorMessage(
    new Error('Cannot open \\\\server\\Shared Folder\\secret.txt from local bridge'),
  );
  assert.equal(spacedUnc, 'Cannot open [path] from local bridge');
  assert.doesNotMatch(spacedUnc, /server|Shared|Folder|secret\.txt/);

  const hostileInputs = [
    'C:\\' + 'a '.repeat(50_000),
    'C:\\' + 'a\\'.repeat(50_000) + '"',
    '\\\\' + 'a '.repeat(50_000),
    ('C:\\a ' + 'b '.repeat(100)).repeat(500),
    ('\\\\a ' + 'b '.repeat(100)).repeat(500),
  ];
  for (const hostile of hostileInputs) {
    const startedAt = performance.now();
    const result = sanitizePublicErrorMessage(new Error(hostile));
    const elapsedMs = performance.now() - startedAt;
    assert.ok(result.length > 0);
    assert.ok(elapsedMs < 500, 'Expected linear-time path sanitization, took ' + elapsedMs + 'ms');
  }
});

test('redacts spaced POSIX paths and file URLs without swallowing trailing prose', () => {
  assert.equal(
    sanitizePublicErrorMessage(
      new Error('Failed reading /Users/John Doe/Documents/token.txt because policy'),
    ),
    'Failed reading [path] because policy',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('file:///home/Jane Roe/.ssh/id_rsa failed')),
    '[path] failed',
  );

  const hostileInputs = [
    '/Users/' + 'a b '.repeat(25_000),
    '/Users/a b '.repeat(10_000),
  ];
  for (const hostile of hostileInputs) {
    const startedAt = performance.now();
    const result = sanitizePublicErrorMessage(new Error(hostile));
    const elapsedMs = performance.now() - startedAt;
    assert.ok(result.length > 0);
    assert.ok(
      elapsedMs < 250,
      'Expected linear-time POSIX path sanitization, took ' + elapsedMs + 'ms',
    );
  }
});

test('strips ANSI and control characters before secret and path redaction and covers extra file URI/POSIX roots', () => {
  assert.equal(
    redactSensitiveText('token=tok_ab\x1b[0mcdef', ['tok_abcdef']),
    'token=[REDACTED]',
  );
  assert.equal(
    redactSensitiveText('token=tok_ab\u0000cdef', ['tok_abcdef']),
    'token=[REDACTED]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed C:\x1b[0m\\Users\\alice\\secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed /Users\x1b[0m/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://localhost/Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://fileserver/share/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('error,/Users/alice/secret.txt')),
    'error,[path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Open /private/var/folders/x/secret.txt and /private/tmp/a.txt')),
    'Open [path] and [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('WSL /mnt/c/Users/alice/secret.txt failed')),
    'WSL [path] failed',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed FILE:///Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://LOCALHOST/Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Cannot read file:////corp-fs/private/data.txt')),
    'Cannot read [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Cannot read file:////tmp/secret.txt')),
    'Cannot read [path]',
  );
});

test('redacts multi-slash and localhost:port file URIs, strips C1 controls, and stays linear', () => {
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file:////localhost/Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://///localhost/Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://///server/share/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://localhost:80/Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(
      new Error('Failed file:////LOCALHOST:8080/Users/John Doe/secret.txt because policy'),
    ),
    'Failed [path] because policy',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file:////server:445/share/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://///Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    redactSensitiveText('token=tok_ab\u009b0mcdef \u0080\u009d\u009fend', ['tok_abcdef']),
    'token=[REDACTED] end',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('\u009b31msecret\u009b0m file:////localhost/Users/alice/a.txt')),
    'secret [path]',
  );

  const hostileInputs = [
    'file:' + '/'.repeat(50_000) + 'x',
    'file:' + '/'.repeat(50_000) + 'localhost ',
    'file:////a/' + 'b '.repeat(25_000) + ':',
    'file:////' + 'a'.repeat(50_000) + '/x',
    'file://///Users/' + 'a b '.repeat(25_000),
  ];
  for (const hostile of hostileInputs) {
    const startedAt = performance.now();
    const result = sanitizePublicErrorMessage(new Error(hostile));
    const elapsedMs = performance.now() - startedAt;
    assert.ok(result.length > 0);
    assert.ok(elapsedMs < 500, 'Expected linear-time file URI sanitization, took ' + elapsedMs + 'ms');
  }
});

test('strips 8-bit C1 CSI/OSC escape sequences without breaking secret or path redaction anchors', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456';
  assert.equal(
    redactSensitiveText('\u009B31mBearer secret-token-123\u009B0m'),
    'Bearer [REDACTED]',
  );
  assert.equal(redactSensitiveText('\u009B31m' + jwt), '[REDACTED]');
  assert.equal(
    sanitizePublicErrorMessage(new Error('\u009B31m/Users/alice/secret.txt')),
    '[path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('\u009B31mfile://localhost/Users/alice/secret.txt')),
    '[path]',
  );
  assert.equal(
    redactSensitiveText('\u009D0;title\u0007Bearer secret-bel'),
    'Bearer [REDACTED]',
  );
  assert.equal(
    redactSensitiveText('\u009D0;title\x1B\\Bearer secret-esc-st'),
    'Bearer [REDACTED]',
  );
  assert.equal(
    redactSensitiveText('\u009D0;title\u009CBearer secret-c1-st'),
    'Bearer [REDACTED]',
  );
  assert.equal(
    redactSensitiveText('\x1B]0;title\u009CBearer secret-7bit-c1-st'),
    'Bearer [REDACTED]',
  );
  assert.equal(
    redactSensitiveText('\u009D0;Bearer leaked-in-osc\u0007ok'),
    'ok',
  );
  // Bare leftover C1 controls (without a valid CSI/OSC terminator) are still stripped.
  assert.equal(redactSensitiveText('\u0080\u009B\u009D\u009Fclean'), 'clean');

  const hostileC1 = [
    '\u009D'.repeat(50_000),
    '\u009B' + '0'.repeat(50_000) + ' '.repeat(50_000),
    '\u009D0;'.repeat(25_000),
  ];
  for (const hostile of hostileC1) {
    const startedAt = performance.now();
    const result = redactSensitiveText(hostile);
    const elapsedMs = performance.now() - startedAt;
    assert.equal(typeof result, 'string');
    assert.ok(elapsedMs < 500, 'Expected linear-time C1 stripping, took ' + elapsedMs + 'ms');
  }
});

test('redacts bracketed IPv6 and userinfo file URIs linearly', () => {
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://[::1]/Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file:////[::1]:8080/share/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://[fe80::1]/Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://[fe80::1%25eth0]:8080/share/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://user:pass@localhost/Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://user:pass@localhost/share/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://user:pass@[::1]:8080/share/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://user:pass@fileserver/share/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://@server/share/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://@localhost/Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://@[::1]/Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(
      new Error('Failed file://alice@example.com:pass@fileserver/share/secret.txt'),
    ),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(
      new Error('Failed file://alice@example.com:pass@[::1]:8080/Users/alice/secret.txt'),
    ),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://localhost/non-sensitive/path')),
    'Failed file://localhost/non-sensitive/path',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed [file://[::1]/Users/alice/secret.txt]')),
    'Failed [[path]]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file:////[::1]/share/file.txt because policy')),
    'Failed [path] because policy',
  );

  // Redacts startup-style status.error messages with the loaded bearer token.
  const token = 'bridge-local-token-xyz';
  assert.equal(
    redactSensitiveText('\u009B31mCodex auth error: Bearer secret-1 token=' + token, [token]),
    'Codex auth error: Bearer [REDACTED] token=[REDACTED]',
  );

  const hostileInputs = [
    'file://[' + 'a'.repeat(50_000),
    'file://' + 'a'.repeat(50_000) + '@' + 'b'.repeat(50_000),
    'file://' + 'a@'.repeat(25_000) + ' ',
    'file://' + '@'.repeat(50_000) + 'a:1',
    'file://' + 'a:1@'.repeat(25_000),
    'file://' + ('@' + 'a'.repeat(500)).repeat(200) + ' ',
    'file:' + '/'.repeat(20_000) + '@'.repeat(20_000) + 'localhost/x',
    'file://' + 'a'.repeat(50_000) + ':' + '1'.repeat(50_000),
    'file:////' + '/'.repeat(50_000) + '[::1]',
  ];
  for (const hostile of hostileInputs) {
    const startedAt = performance.now();
    const result = sanitizePublicErrorMessage(new Error(hostile));
    const elapsedMs = performance.now() - startedAt;
    assert.ok(result.length > 0);
    assert.ok(
      elapsedMs < 500,
      'Expected linear-time IPv6/userinfo file URI sanitization, took ' + elapsedMs + 'ms',
    );
  }
});

test('redacts empty ports, RFC 3986 userinfo sub-delims, backslash separators, and angle-bracketed file URIs', () => {
  // Finding #1: RFC 3986 empty port (:).
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://fileserver:/share/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://[::1]:/share/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://user:pass@fileserver:/share/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://localhost:/Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://user:pass@localhost:/Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://user:pass@[::1]:/Users/alice/secret.txt')),
    'Failed [path]',
  );

  // Finding #2: RFC 3986 userinfo sub-delimiters (;, ,, ), ').
  for (const uri of [
    'file://user;role=admin@fileserver/share/secret.txt',
    'file://user:p,ass@fileserver/share/secret.txt',
    'file://user:p)ass@fileserver/share/secret.txt',
    "file://user:p'ass@fileserver/share/secret.txt",
    'file://user;role=admin@localhost/Users/alice/secret.txt',
    'file://user:p,ass@localhost/Users/alice/secret.txt',
    'file://user:p)ass@localhost/Users/alice/secret.txt',
    "file://user:p'ass@localhost/Users/alice/secret.txt",
  ]) {
    assert.equal(sanitizePublicErrorMessage(new Error('Failed ' + uri)), 'Failed [path]');
  }

  // Wrapper quotes/parens still prevent swallowing unrelated trailing emails.
  assert.equal(
    sanitizePublicErrorMessage(new Error("Failed 'file://localhost',email@example.com/foo")),
    "Failed 'file://localhost',email@example.com/foo",
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed (file://localhost) email@example.com/foo')),
    'Failed (file://localhost) email@example.com/foo',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error("Failed 'file://user:pass@fileserver/share/secret.txt'")),
    "Failed '[path]'",
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed (file://user:pass@fileserver/share/secret.txt)')),
    'Failed ([path])',
  );

  // Finding #4: backslash authority-to-path separator.
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://user:pass@fileserver\\share\\secret.txt')),
    'Failed [path]',
  );

  // Finding #5: angle-bracketed file:// and POSIX paths, without [path]] artifacts.
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed <file://[::1]/share/secret.txt>')),
    'Failed <[path]>',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed <file://user:pass@fileserver/share/secret.txt>')),
    'Failed <[path]>',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed </Users/alice/secret.txt>')),
    'Failed <[path]>',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://user:pass@fileserver/C:/Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(
      new Error('Failed file://user:pass@fileserver/C:/Users/John Doe/secret.txt because policy'),
    ),
    'Failed [path] because policy',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://[::1]/C:/Users/alice/secret.txt')),
    'Failed [path]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://localhost/C:/Users/alice/secret.txt')),
    'Failed [path]',
  );

  // Non-sensitive localhost URI without userinfo remains visible.
  assert.equal(
    sanitizePublicErrorMessage(new Error('Failed file://localhost/non-sensitive/path')),
    'Failed file://localhost/non-sensitive/path',
  );
});

test('strips ECMA-48 DCS/SOS/PM/APC control strings and malformed or nested OSC sequences linearly', () => {
  for (const [label, seq] of [
    ['C1 DCS', '\u0090junk\u009C'],
    ['7-bit DCS', '\x1BPjunk\x1B\\'],
    ['C1 SOS', '\u0098junk\u009C'],
    ['7-bit SOS', '\x1BXjunk\x1B\\'],
    ['C1 PM', '\u009Ejunk\u009C'],
    ['7-bit PM', '\x1B^junk\x1B\\'],
    ['C1 APC', '\u009Fjunk\u009C'],
    ['7-bit APC', '\x1B_junk\x1B\\'],
  ] as const) {
    assert.equal(
      redactSensitiveText('tok_ab' + seq + 'cdef', ['tok_abcdef']),
      '[REDACTED]',
      label + ' should not split literal secret',
    );
    assert.equal(
      redactSensitiveText('Bearer' + seq + ' secret-token'),
      'Bearer [REDACTED]',
      label + ' should not bypass Bearer pattern',
    );
  }

  // Malformed OSC containing stray ESC and nested OSC introducer must not fuse onto Bearer.
  assert.equal(
    sanitizePublicErrorMessage(new Error('\u009D0;title\x1Babc\u0007Bearer secret')),
    'Bearer [REDACTED]',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('\u009D0;outer\u009D1;inner\u0007Bearer secret')),
    'Bearer [REDACTED]',
  );
  // Unterminated OSC stops at newline so the next line stays visible and redacted.
  assert.equal(
    redactSensitiveText('\u009D0;outer\nBearer secret', [], { preserveNewlines: true }),
    '0;outer\nBearer [REDACTED]',
  );
  // DCS/SOS/PM/APC are not terminated by BEL, only by ST.
  assert.equal(redactSensitiveText('\u0090payload\u0007ok'), 'payloadok');

  const hostile = [
    '\u0090'.repeat(50_000) + 'end',
    '\u009D'.repeat(50_000) + 'end',
    '\x1BP'.repeat(25_000) + 'end',
    '\u009D' + 'a'.repeat(100_000),
    '\u009D' + 'a'.repeat(100_000) + '\x1Ba',
    'file://' + 'a@'.repeat(50_000) + 'localhost/Users/a/b',
    'file://' + 'a@'.repeat(50_000) + '[::1]/Users/a/b',
    'file://' + 'a@'.repeat(50_000) + 'x',
    'file://[' + 'a'.repeat(100_000) + ']/x',
    'file://[' + ':'.repeat(100_000),
    'file://host:' + '1'.repeat(100_000) + 'x',
    'file://' + '@'.repeat(50_000) + 'localhost/Users/a/b',
    'file:' + '/'.repeat(50_000) + 'user@localhost/Users/a/b',
    'file://' + 'a:'.repeat(30_000) + '@localhost/Users/a/b',
    'file://a@b '.repeat(10_000),
    'file://a@localhost:'.repeat(10_000),
    'file://'.repeat(20_000) + '[::1]/a',
    'file://' + 'a@'.repeat(50_000) + 'localhost/non',
    'file://' + 'a@'.repeat(50_000) + 'localhost:',
    'file:' + '/'.repeat(50_000) + 'a@localhost/x',
  ];
  for (const input of hostile) {
    const startedAt = performance.now();
    const result = sanitizePublicErrorMessage(new Error(input));
    const elapsedMs = performance.now() - startedAt;
    assert.ok(result.length > 0);
    assert.ok(elapsedMs < 500, 'Expected linear-time sanitization, took ' + elapsedMs + 'ms');
  }
});
