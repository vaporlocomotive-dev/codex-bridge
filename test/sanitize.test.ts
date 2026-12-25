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
    redactSensitiveText('token=tok_ab\u009bcdef \u0080\u009d\u009fend', ['tok_abcdef']),
    'token=[REDACTED] end',
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('\u009b31msecret\u009b0m file:////localhost/Users/alice/a.txt')),
    '31msecret0m [path]',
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
