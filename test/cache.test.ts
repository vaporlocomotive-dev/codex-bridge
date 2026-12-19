import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TranslationCache } from '../src/cache.js';

test('does not publish a failed append and permits a queued same-key retry', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-failure-'));
  try {
    const cacheDirectory = path.join(directory, 'cache');
    const cacheFile = path.join(cacheDirectory, 'translations.jsonl');
    const cache = new TranslationCache(cacheFile, 100);
    await cache.initialize();
    await cache.set('shared', 'old');

    await rm(cacheDirectory, { recursive: true, force: true });
    await writeFile(cacheDirectory, 'blocks appends', 'utf8');

    const failedWrite = cache.set('shared', 'failed');
    const observedFailure = failedWrite.catch((error: unknown) => {
      assert.equal(cache.get('shared'), 'old');
      rmSync(cacheDirectory, { force: true });
      mkdirSync(cacheDirectory, { recursive: true });
      throw error;
    });
    const durableWrite = cache.set('shared', 'durable');

    await assert.rejects(observedFailure);
    await durableWrite;
    assert.equal(cache.get('shared'), 'durable');

    const contents = await readFile(cacheFile, 'utf8');
    assert.doesNotMatch(contents, /"value":"failed"/);
    assert.match(contents, /"value":"durable"/);

    const reloaded = new TranslationCache(cacheFile, 100);
    await reloaded.initialize();
    assert.equal(reloaded.get('shared'), 'durable');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('serializes concurrent same-key writes and compacts the durable latest value', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-concurrent-'));
  try {
    const cacheFile = path.join(directory, 'translations.jsonl');
    const cache = new TranslationCache(cacheFile, 1);
    await cache.initialize();

    const first = cache.set('shared', 'first');
    const second = cache.set('shared', 'second');
    assert.equal(cache.get('shared'), undefined);
    await Promise.all([first, second]);

    assert.equal(cache.get('shared'), 'second');
    const records = (await readFile(cacheFile, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { key: string; value: string })
      .map(({ key, value }) => ({ key, value }));
    assert.deepEqual(records, [{ key: 'shared', value: 'second' }]);

    const reloaded = new TranslationCache(cacheFile, 1);
    await reloaded.initialize();
    assert.equal(reloaded.get('shared'), 'second');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('publishes a durable append and preserves original file when compaction fails', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-compaction-'));
  try {
    const cacheFile = path.join(directory, 'translations.jsonl');
    const cache = new TranslationCache(cacheFile, 1);
    await cache.initialize();
    await cache.set('shared', 'first');

    mkdirSync(cacheFile + '.tmp');
    await cache.set('shared', 'durable');
    assert.equal(cache.get('shared'), 'durable');

    const contents = await readFile(cacheFile, 'utf8');
    assert.match(contents, /"value":"first"/);
    assert.match(contents, /"value":"durable"/);

    const reloaded = new TranslationCache(cacheFile, 1);
    await reloaded.initialize();
    assert.equal(reloaded.get('shared'), 'durable');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('recovers from a truncated trailing line with a leading newline and restricts POSIX file mode', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-trunc-'));
  try {
    const cacheFile = path.join(directory, 'translations.jsonl');
    await writeFile(
      cacheFile,
      JSON.stringify({ key: 'first', value: 'one', createdAt: '2026-01-01T00:00:00Z' }) +
        '\n{"key":"truncated","val',
      'utf8',
    );

    const cache = new TranslationCache(cacheFile, 10, true);
    await cache.initialize();
    assert.equal(cache.get('first'), 'one');

    await cache.set('second', 'two');
    assert.equal(cache.get('second'), 'two');

    const reloaded = new TranslationCache(cacheFile, 10, true);
    await reloaded.initialize();
    assert.equal(reloaded.get('first'), 'one');
    assert.equal(reloaded.get('second'), 'two');

    const freshFile = path.join(directory, 'fresh.jsonl');
    const freshCache = new TranslationCache(freshFile, 10, true);
    await freshCache.initialize();
    await freshCache.set('k', 'v');
    if (process.platform !== 'win32') {
      const info = await stat(freshFile);
      assert.equal(info.mode & 0o777, 0o600);
    }

    const memoryOnly = new TranslationCache(path.join(directory, 'unused.jsonl'), 2, false);
    const immediate = memoryOnly.set('a', '1');
    assert.equal(memoryOnly.get('a'), '1');
    await immediate;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
