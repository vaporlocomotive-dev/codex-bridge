import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';

const MANAGED_ENV = [
  'CODEX_BRIDGE_HOME',
  'CODEX_TRANSLATOR_HOME',
  'CODEX_BRIDGE_DATA_DIR',
  'CODEX_TRANSLATOR_DATA_DIR',
  'CODEX_BRIDGE_HOST',
  'CODEX_TRANSLATOR_HOST',
  'CODEX_BRIDGE_NO_AUTH',
  'CODEX_TRANSLATOR_NO_AUTH',
  'CODEX_BRIDGE_PORT',
  'CODEX_TRANSLATOR_PORT',
  'CODEX_BRIDGE_BODY_LIMIT',
  'CODEX_TRANSLATOR_BODY_LIMIT',
  'CODEX_BRIDGE_MAX_CONCURRENCY',
  'CODEX_TRANSLATOR_MAX_CONCURRENCY',
  'CODEX_BRIDGE_REASONING_EFFORT',
  'CODEX_TRANSLATOR_REASONING_EFFORT',
  'CODEX_BRIDGE_PERSIST_CACHE',
  'CODEX_TRANSLATOR_PERSIST_CACHE',
  'CODEX_BRIDGE_SOURCE',
  'CODEX_TRANSLATOR_SOURCE',
  'CODEX_BRIDGE_TARGET',
  'CODEX_TRANSLATOR_TARGET',
] as const;

test('prefers CODEX_BRIDGE settings and falls back to v0.1 names', () => {
  const saved = new Map<string, string | undefined>(
    MANAGED_ENV.map((name) => [name, process.env[name]]),
  );
  try {
    for (const name of MANAGED_ENV) {
      delete process.env[name];
    }
    const legacyHome = path.join(os.tmpdir(), 'legacy-codex-bridge-home');
    process.env.CODEX_TRANSLATOR_HOME = legacyHome;
    process.env.CODEX_TRANSLATOR_PORT = '9001';
    process.env.CODEX_TRANSLATOR_MAX_CONCURRENCY = '3';
    process.env.CODEX_TRANSLATOR_REASONING_EFFORT = 'medium';

    const legacy = loadConfig();
    assert.equal(legacy.port, 9001);
    assert.equal(legacy.maxConcurrentGenerations, 3);
    assert.equal(legacy.reasoningEffort, 'medium');
    assert.equal(legacy.dataDirectory, path.join(legacyHome, 'data'));

    const canonicalHome = path.join(os.tmpdir(), 'canonical-codex-bridge-home');
    process.env.CODEX_BRIDGE_HOME = canonicalHome;
    process.env.CODEX_BRIDGE_PORT = '9002';
    process.env.CODEX_BRIDGE_MAX_CONCURRENCY = '5';
    process.env.CODEX_BRIDGE_REASONING_EFFORT = 'none';

    const canonical = loadConfig();
    assert.equal(canonical.port, 9002);
    assert.equal(canonical.maxConcurrentGenerations, 5);
    assert.equal(canonical.reasoningEffort, 'none');
    assert.equal(canonical.dataDirectory, path.join(canonicalHome, 'data'));

    process.env.CODEX_BRIDGE_HOST = ' 127.0.0.1 ';
    process.env.CODEX_BRIDGE_REASONING_EFFORT = ' HIGH ';
    const trimmed = loadConfig();
    assert.equal(trimmed.host, '127.0.0.1');
    assert.equal(trimmed.reasoningEffort, 'high');

    process.env.CODEX_BRIDGE_HOST = ' LOCALHOST ';
    assert.equal(loadConfig().host, 'localhost');
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});

test('resolves relative data directories against CODEX_BRIDGE_HOME', () => {
  const saved = new Map<string, string | undefined>(
    MANAGED_ENV.map((name) => [name, process.env[name]]),
  );
  try {
    for (const name of MANAGED_ENV) {
      delete process.env[name];
    }
    const home = path.join(os.tmpdir(), 'codex-bridge-relative-data-home');
    process.env.CODEX_BRIDGE_HOME = home;
    process.env.CODEX_BRIDGE_DATA_DIR = 'custom-data';
    const relativeData = loadConfig();
    assert.equal(relativeData.dataDirectory, path.join(home, 'custom-data'));
    assert.equal(relativeData.runtimeDirectory, path.join(home, 'custom-data', 'runtime'));

    delete process.env.CODEX_BRIDGE_HOME;
    process.env.CODEX_TRANSLATOR_HOME = home;
    delete process.env.CODEX_BRIDGE_DATA_DIR;
    process.env.CODEX_TRANSLATOR_DATA_DIR = 'legacy-data';
    const legacyRelativeData = loadConfig();
    assert.equal(legacyRelativeData.dataDirectory, path.join(home, 'legacy-data'));
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});

test('enforces loopback-only binding even with no-auth and normalizes loopback host', () => {
  const saved = new Map<string, string | undefined>(
    MANAGED_ENV.map((name) => [name, process.env[name]]),
  );
  try {
    for (const name of MANAGED_ENV) {
      delete process.env[name];
    }

    process.env.CODEX_BRIDGE_HOST = ' LOCALHOST ';
    assert.equal(loadConfig().host, 'localhost');

    for (const noAuth of ['false', 'true']) {
      process.env.CODEX_BRIDGE_NO_AUTH = noAuth;
      for (const badHost of ['0.0.0.0', '::', '192.168.1.10', 'example.com']) {
        process.env.CODEX_BRIDGE_HOST = badHost;
        assert.throws(() => loadConfig(), /must be a loopback address/);
      }
    }
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});

test('falls back to safe defaults when optional string or boolean env vars are blank', () => {
  const saved = new Map<string, string | undefined>(
    MANAGED_ENV.map((name) => [name, process.env[name]]),
  );
  try {
    for (const name of MANAGED_ENV) {
      delete process.env[name];
    }

    process.env.CODEX_TRANSLATOR_DATA_DIR = path.join(os.tmpdir(), 'legacy-data');
    process.env.CODEX_TRANSLATOR_PERSIST_CACHE = 'false';
    process.env.CODEX_TRANSLATOR_SOURCE = 'ja';
    process.env.CODEX_TRANSLATOR_TARGET = 'en';

    process.env.CODEX_BRIDGE_HOME = '   ';
    process.env.CODEX_BRIDGE_DATA_DIR = '   ';
    process.env.CODEX_BRIDGE_HOST = '   ';
    process.env.CODEX_BRIDGE_REASONING_EFFORT = '   ';
    process.env.CODEX_BRIDGE_PERSIST_CACHE = '   ';
    process.env.CODEX_BRIDGE_SOURCE = '   ';
    process.env.CODEX_BRIDGE_TARGET = '   ';

    const config = loadConfig();
    assert.equal(config.cachePersistent, true);
    assert.equal(config.dataDirectory, path.join(path.resolve(process.cwd()), 'data'));
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.reasoningEffort, 'low');
    assert.equal(config.defaultSource, 'auto');
    assert.equal(config.defaultTarget, 'ko');
    assert.equal(config.bodyLimitBytes, 12_582_912);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});

test('uses 12 MiB default body limit and enforces 1 KiB..16 MiB bounds', () => {
  const saved = new Map<string, string | undefined>(
    MANAGED_ENV.map((name) => [name, process.env[name]]),
  );
  try {
    for (const name of MANAGED_ENV) {
      delete process.env[name];
    }

    assert.equal(loadConfig().bodyLimitBytes, 12_582_912);

    process.env.CODEX_TRANSLATOR_BODY_LIMIT = '4194304';
    assert.equal(loadConfig().bodyLimitBytes, 4_194_304);

    process.env.CODEX_BRIDGE_BODY_LIMIT = '16777216';
    assert.equal(loadConfig().bodyLimitBytes, 16_777_216);

    process.env.CODEX_BRIDGE_BODY_LIMIT = '1024';
    assert.equal(loadConfig().bodyLimitBytes, 1_024);

    process.env.CODEX_BRIDGE_BODY_LIMIT = '1023';
    assert.throws(() => loadConfig(), /CODEX_BRIDGE_BODY_LIMIT must be an integer between 1024 and 16777216/);

    process.env.CODEX_BRIDGE_BODY_LIMIT = '16777217';
    assert.throws(() => loadConfig(), /CODEX_BRIDGE_BODY_LIMIT must be an integer between 1024 and 16777216/);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});

test('parses valid boolean spellings and rejects invalid boolean env values', () => {
  const saved = new Map<string, string | undefined>(
    MANAGED_ENV.map((name) => [name, process.env[name]]),
  );
  try {
    for (const name of MANAGED_ENV) {
      delete process.env[name];
    }

    const targets: Array<{
      envName: 'CODEX_BRIDGE_PERSIST_CACHE' | 'CODEX_BRIDGE_NO_AUTH';
      read: (config: ReturnType<typeof loadConfig>) => boolean;
    }> = [
      { envName: 'CODEX_BRIDGE_PERSIST_CACHE', read: (config) => config.cachePersistent },
      { envName: 'CODEX_BRIDGE_NO_AUTH', read: (config) => config.noAuth },
    ];
    const trueValues = ['1', 'true', 'TRUE', ' True ', 'yes', 'YES', ' Yes ', 'on', 'ON', ' On '];
    const falseValues = ['0', 'false', 'FALSE', ' False ', 'no', 'NO', ' No ', 'off', 'OFF', ' Off '];
    const invalidValues = ['treu', 'disabled', '2'];

    for (const target of targets) {
      for (const value of trueValues) {
        process.env[target.envName] = value;
        assert.equal(target.read(loadConfig()), true, `${target.envName}=${value}`);
      }
      for (const value of falseValues) {
        process.env[target.envName] = value;
        assert.equal(target.read(loadConfig()), false, `${target.envName}=${value}`);
      }
      for (const value of invalidValues) {
        process.env[target.envName] = value;
        assert.throws(
          () => loadConfig(),
          new RegExp(`^Error: ${target.envName} must be a boolean$`),
        );
      }
      delete process.env[target.envName];
    }
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});
