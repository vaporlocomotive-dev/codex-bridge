import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadLocalAuth, tokenMatches } from '../src/auth.js';

const TOKEN_ENV_NAMES = ['CODEX_BRIDGE_TOKEN', 'CODEX_TRANSLATOR_TOKEN'] as const;

test('tokenMatches rejects empty tokens, malformed schemes, and mismatches', () => {
  assert.equal(tokenMatches(null, undefined), true);
  assert.equal(tokenMatches(null, 'anything'), true);

  assert.equal(tokenMatches('', 'Bearer '), false);
  assert.equal(tokenMatches('', 'Bearer a'), false);
  assert.equal(tokenMatches('local-secret', undefined), false);
  assert.equal(tokenMatches('local-secret', ''), false);
  assert.equal(tokenMatches('local-secret', 'Bearer '), false);
  assert.equal(tokenMatches('local-secret', 'Bearer'), false);
  assert.equal(tokenMatches('local-secret', 'Basic local-secret'), false);
  assert.equal(tokenMatches('local-secret', 'Bearer  local-secret'), false);
  assert.equal(tokenMatches('local-secret', 'Bearer local-secret '), false);
  assert.equal(tokenMatches('local-secret', 'Bearer wrong'), false);
  assert.equal(tokenMatches('local-secret', 'Bearer local-secret-extra'), false);

  assert.equal(tokenMatches('local-secret', 'Bearer local-secret'), true);
  assert.equal(tokenMatches('local-secret', 'bearer local-secret'), true);
});

test('loadLocalAuth manages token creation, validation, concurrency, and env control chars', async (context) => {
  const saved = new Map<string, string | undefined>(
    TOKEN_ENV_NAMES.map((name) => [name, process.env[name]]),
  );
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-auth-test-'));
  context.after(async () => {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    await rm(directory, { recursive: true, force: true });
  });

  for (const name of TOKEN_ENV_NAMES) {
    delete process.env[name];
  }

  const tokenFile = path.join(directory, 'token.txt');
  const [first, second] = await Promise.all([
    loadLocalAuth(tokenFile, false),
    loadLocalAuth(tokenFile, false),
  ]);
  assert.equal(first.token, second.token);
  assert.ok(first.token && first.token.length >= 64);
  assert.equal([first.created, second.created].filter(Boolean).length, 1);
  assert.equal((await readFile(tokenFile, 'utf8')).trim(), first.token);

  const reused = await loadLocalAuth(tokenFile, false);
  assert.equal(reused.created, false);
  assert.equal(reused.token, first.token);

  const shortFile = path.join(directory, 'short.txt');
  await writeFile(shortFile, 'too-short\n', 'utf8');
  await assert.rejects(loadLocalAuth(shortFile, false), /Local token file is invalid/);

  for (const [label, content] of [
    ['embedded-newline', 'a'.repeat(20) + '\n' + 'b'.repeat(20) + '\n'],
    ['embedded-cr', 'a'.repeat(20) + '\r' + 'b'.repeat(20) + '\n'],
    ['embedded-nul', 'a'.repeat(20) + '\u0000' + 'b'.repeat(20) + '\n'],
    ['embedded-esc', 'a'.repeat(20) + '\u001B' + 'b'.repeat(20) + '\n'],
    ['embedded-del', 'a'.repeat(20) + '\u007F' + 'b'.repeat(20) + '\n'],
  ] as const) {
    const badControlFile = path.join(directory, label + '.txt');
    await writeFile(badControlFile, content, 'utf8');
    await assert.rejects(
      loadLocalAuth(badControlFile, false),
      /Local token file is invalid/,
      label,
    );
  }

  const noAuth = await loadLocalAuth(shortFile, true);
  assert.equal(noAuth.token, null);
  assert.equal(noAuth.created, false);

  process.env.CODEX_BRIDGE_TOKEN = 'invalid\ntoken';
  await assert.rejects(loadLocalAuth(tokenFile, false), /control characters/);

  process.env.CODEX_BRIDGE_TOKEN = 'invalid\rtoken';
  await assert.rejects(loadLocalAuth(tokenFile, false), /control characters/);

  process.env.CODEX_BRIDGE_TOKEN = '  custom-env-token-value-with-enough-length  ';
  const fromEnv = await loadLocalAuth(tokenFile, false);
  assert.equal(fromEnv.token, 'custom-env-token-value-with-enough-length');
  assert.equal(fromEnv.created, false);
});

test('creates token.txt atomically under concurrent startup without exposing empty tokens', async () => {
  const savedBridge = process.env.CODEX_BRIDGE_TOKEN;
  const savedLegacy = process.env.CODEX_TRANSLATOR_TOKEN;
  delete process.env.CODEX_BRIDGE_TOKEN;
  delete process.env.CODEX_TRANSLATOR_TOKEN;
  try {
    for (let iteration = 0; iteration < 25; iteration += 1) {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-auth-test-'));
      const tokenFile = path.join(directory, 'token.txt');
      try {
        const results = await Promise.all(
          Array.from({ length: 8 }, () => loadLocalAuth(tokenFile, false)),
        );
        const firstToken = results[0]?.token;
        assert.ok(typeof firstToken === 'string' && firstToken.length === 64);
        assert.equal(results.filter((entry) => entry.created).length, 1);
        assert.ok(results.every((entry) => entry.token === firstToken));
        assert.equal(tokenMatches(firstToken, 'Bearer ' + firstToken), true);
        assert.equal(tokenMatches(firstToken, 'Bearer '), false);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  } finally {
    if (savedBridge === undefined) {
      delete process.env.CODEX_BRIDGE_TOKEN;
    } else {
      process.env.CODEX_BRIDGE_TOKEN = savedBridge;
    }
    if (savedLegacy === undefined) {
      delete process.env.CODEX_TRANSLATOR_TOKEN;
    } else {
      process.env.CODEX_TRANSLATOR_TOKEN = savedLegacy;
    }
  }
});
