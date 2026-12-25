import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { lstat, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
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

    const internal = cache as unknown as { compact: () => Promise<boolean> };
    const originalCompact = internal.compact.bind(cache);
    internal.compact = async () => false;
    await cache.set('shared', 'durable');
    internal.compact = originalCompact;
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

test('backs off compaction after failure and recovers with a leading newline after failed append', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-backoff-'));
  try {
    // 1) Compaction failure backs off nextCompactAt (no retry storm on consecutive writes).
    const cacheFile = path.join(directory, 'backoff.jsonl');
    const cache = new TranslationCache(cacheFile, 1);
    await cache.initialize();
    await cache.set('k', 'v1');

    // Block compaction on diskEntries === 2 (maxEntries * 2).
    const internal = cache as unknown as { compact: () => Promise<boolean> };
    const originalCompact = internal.compact.bind(cache);
    internal.compact = async () => false;
    await cache.set('k', 'v2');
    // Unblock compaction immediately; backoff should defer retry by max(100, floor(1/4)) = 100 writes.
    internal.compact = originalCompact;

    for (let index = 3; index <= 6; index += 1) {
      await cache.set('k', 'v' + index);
    }
    const linesDuringBackoff = (await readFile(cacheFile, 'utf8')).trim().split(/\r?\n/);
    assert.equal(linesDuringBackoff.length, 6);

    // Reach diskEntries === 102 (2 + 100) so compaction runs again and shrinks file back to 1 line.
    for (let index = 7; index <= 102; index += 1) {
      await cache.set('k', 'v' + index);
    }
    const linesAfterBackoff = (await readFile(cacheFile, 'utf8')).trim().split(/\r?\n/);
    assert.equal(linesAfterBackoff.length, 1);
    assert.equal(
      (JSON.parse(linesAfterBackoff[0] ?? '{}') as { value: string }).value,
      'v102',
    );

    // 2) Failed append sets needsLeadingNewline so the next write starts on a fresh line.
    const partialDir = path.join(directory, 'partial');
    const partialFile = path.join(partialDir, 'translations.jsonl');
    const partialCache = new TranslationCache(partialFile, 100);
    await partialCache.initialize();
    await partialCache.set('first', 'one');

    await rm(partialDir, { recursive: true, force: true });
    await writeFile(partialDir, 'blocks appends', 'utf8');
    await assert.rejects(partialCache.set('broken', 'never'));
    assert.equal(partialCache.get('broken'), undefined);

    // Simulate a truncated partial line left behind when the directory is restored.
    await rm(partialDir, { force: true });
    mkdirSync(partialDir, { recursive: true });
    await writeFile(
      partialFile,
      JSON.stringify({ key: 'first', value: 'one', createdAt: '2026-01-01T00:00:00Z' }) +
        '\n{"key":"partial","val',
      'utf8',
    );

    await partialCache.set('recovered', 'two');
    assert.equal(partialCache.get('recovered'), 'two');

    const reloaded = new TranslationCache(partialFile, 100);
    await reloaded.initialize();
    assert.equal(reloaded.get('first'), 'one');
    assert.equal(reloaded.get('recovered'), 'two');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('initialize is idempotent and resets in-memory and disk bookkeeping on reload', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-reinit-'));
  try {
    const cacheFile = path.join(directory, 'translations.jsonl');
    await writeFile(
      cacheFile,
      [
        JSON.stringify({ key: 'a', value: '1', createdAt: '2026-01-01T00:00:00Z' }),
        JSON.stringify({ key: 'b', value: '2', createdAt: '2026-01-01T00:00:00Z' }),
      ].join('\n') + '\n',
      'utf8',
    );

    const cache = new TranslationCache(cacheFile, 2, true);
    await cache.initialize();
    assert.equal(cache.size, 2);
    assert.equal(cache.get('a'), '1');

    await cache.initialize();
    assert.equal(cache.size, 2);
    assert.equal(cache.get('a'), '1');
    assert.equal(cache.get('b'), '2');

    // diskEntries was reset to 2 (not accumulated to 4), so the 3rd record does not compact prematurely.
    await cache.set('c', '3');
    const linesAfterOneWrite = (await readFile(cacheFile, 'utf8')).trim().split(/\r?\n/);
    assert.equal(linesAfterOneWrite.length, 3);

    // 4th record reaches maxEntries * 2 (4) and triggers compaction down to maxEntries (2).
    await cache.set('d', '4');
    const linesAfterCompaction = (await readFile(cacheFile, 'utf8')).trim().split(/\r?\n/);
    assert.equal(linesAfterCompaction.length, 2);

    // Re-initialize after deleting the file clears stale in-memory state.
    await rm(cacheFile, { force: true });
    await cache.initialize();
    assert.equal(cache.size, 0);
    assert.equal(cache.get('d'), undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('streams initialize and batched compact across >64 KiB, empty files, CRLF, and truncated tails', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-stream-'));
  try {
    // 1) Empty file initializes cleanly with no leading newline on first append.
    const emptyFile = path.join(directory, 'empty.jsonl');
    await writeFile(emptyFile, '', 'utf8');
    const emptyCache = new TranslationCache(emptyFile, 10, true);
    await emptyCache.initialize();
    assert.equal(emptyCache.size, 0);
    await emptyCache.set('first', 'value-1');
    const emptyContents = await readFile(emptyFile, 'utf8');
    assert.equal(emptyContents.startsWith('\n'), false);
    assert.equal(emptyContents.trim().split('\n').length, 1);

    // 2) CRLF file initializes all records and appends without an extra blank line.
    const crlfFile = path.join(directory, 'crlf.jsonl');
    await writeFile(
      crlfFile,
      [
        JSON.stringify({ key: 'c1', value: 'v1', createdAt: '2026-01-01T00:00:00Z' }),
        JSON.stringify({ key: 'c2', value: 'v2', createdAt: '2026-01-01T00:00:00Z' }),
      ].join('\r\n') + '\r\n',
      'utf8',
    );
    const crlfCache = new TranslationCache(crlfFile, 10, true);
    await crlfCache.initialize();
    assert.equal(crlfCache.get('c1'), 'v1');
    assert.equal(crlfCache.get('c2'), 'v2');
    await crlfCache.set('c3', 'v3');
    const crlfLines = (await readFile(crlfFile, 'utf8')).split(/\r?\n/).filter((line) => line.length > 0);
    assert.equal(crlfLines.length, 3);
    assert.equal((await readFile(crlfFile, 'utf8')).includes('\r\n\n'), false);

    // 3) Multi-record >64 KiB round-trip triggers multi-chunk batched compaction.
    const largeFile = path.join(directory, 'large.jsonl');
    const maxEntries = 100;
    const largeCache = new TranslationCache(largeFile, maxEntries, true);
    await largeCache.initialize();
    const payload = '가'.repeat(500);
    for (let index = 0; index < maxEntries; index += 1) {
      await largeCache.set(`k-${index}`, `${index}:${payload}`);
    }
    // Push diskEntries to maxEntries * 2 (200) to force compaction with >100 KiB of JSONL.
    for (let index = 0; index < maxEntries; index += 1) {
      await largeCache.set(`k-${index}`, `updated-${index}:${payload}`);
    }
    const compactedBytes = (await stat(largeFile)).size;
    assert.ok(compactedBytes > 65_536, `expected >64 KiB compacted file, got ${compactedBytes}`);

    const reloadedLarge = new TranslationCache(largeFile, maxEntries, true);
    await reloadedLarge.initialize();
    assert.equal(reloadedLarge.size, maxEntries);
    assert.equal(reloadedLarge.get('k-0'), `updated-0:${payload}`);
    assert.equal(reloadedLarge.get(`k-${maxEntries - 1}`), `updated-${maxEntries - 1}:${payload}`);

    // 4) Truncated trailing line after compacted file sets needsLeadingNewline and recovers cleanly.
    const truncFile = path.join(directory, 'trunc-stream.jsonl');
    await writeFile(
      truncFile,
      JSON.stringify({ key: 'ok', value: 'good', createdAt: '2026-01-01T00:00:00Z' }) +
        '\r\n{"key":"cut","val',
      'utf8',
    );
    const truncCache = new TranslationCache(truncFile, 10, true);
    await truncCache.initialize();
    assert.equal(truncCache.size, 1);
    assert.equal(truncCache.get('ok'), 'good');
    await truncCache.set('after', 'recovered');
    const rawTrunc = await readFile(truncFile, 'utf8');
    assert.match(rawTrunc, /\{"key":"cut","val\n\{"key":"after"/);

    const reloadedTrunc = new TranslationCache(truncFile, 10, true);
    await reloadedTrunc.initialize();
    assert.equal(reloadedTrunc.size, 2);
    assert.equal(reloadedTrunc.get('ok'), 'good');
    assert.equal(reloadedTrunc.get('after'), 'recovered');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('keeps bounded in-memory entries and latest LRU order while streaming initialize', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-trim-'));
  try {
    const cacheFile = path.join(directory, 'translations.jsonl');
    const records = Array.from({ length: 10 }, (_, index) =>
      JSON.stringify({
        key: `a${index}`,
        value: `v${index}`,
        createdAt: '2026-01-01T00:00:00Z',
      }),
    );
    records.push(
      JSON.stringify({ key: 'a0', value: 'updated-0', createdAt: '2026-01-01T00:00:00Z' }),
      JSON.stringify({ key: 'a1', value: 'updated-1', createdAt: '2026-01-01T00:00:00Z' }),
    );
    await writeFile(cacheFile, records.join('\n') + '\n', 'utf8');

    const cache = new TranslationCache(cacheFile, 4, true);
    await cache.initialize();
    assert.equal(cache.size, 4);
    assert.equal(cache.get('a7'), undefined);
    assert.equal(cache.get('a8'), 'v8');
    assert.equal(cache.get('a9'), 'v9');
    assert.equal(cache.get('a0'), 'updated-0');
    assert.equal(cache.get('a1'), 'updated-1');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('compacts a stable snapshot while concurrent cache hits reorder LRU entries', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-snapshot-'));
  try {
    const cacheFile = path.join(directory, 'translations.jsonl');
    const cache = new TranslationCache(cacheFile, 2, true);
    await cache.initialize();
    const payload = 'x'.repeat(40_000);

    let running = true;
    const hits = (async () => {
      while (running) {
        cache.get('k-2');
        cache.get('k-3');
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    })();
    try {
      await Promise.all(
        Array.from({ length: 4 }, (_, index) => cache.set(`k-${index}`, `${index}:${payload}`)),
      );
    } finally {
      running = false;
      await hits;
    }

    const records = (await readFile(cacheFile, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { key: string });
    assert.equal(records.length, 2);
    assert.equal(new Set(records.map((record) => record.key)).size, 2);
    assert.deepEqual(records.map((record) => record.key).sort(), ['k-2', 'k-3']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('compact uses exclusive temp files, ignores pre-existing .tmp artifacts, and preserves 0o600 on POSIX', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-safe-tmp-'));
  try {
    const cacheFile = path.join(directory, 'translations.jsonl');
    const decoyTmp = cacheFile + '.tmp';
    const targetFile = path.join(directory, 'target.txt');
    await writeFile(targetFile, 'sensitive-target', 'utf8');

    if (process.platform !== 'win32') {
      await symlink(targetFile, decoyTmp);
    } else {
      await writeFile(decoyTmp, 'decoy-contents', { encoding: 'utf8', mode: 0o644 });
    }

    const cache = new TranslationCache(cacheFile, 1, true);
    await cache.initialize();
    await cache.set('k', 'v1');
    await cache.set('k', 'v2');

    assert.equal(cache.get('k'), 'v2');
    assert.equal(await readFile(targetFile, 'utf8'), 'sensitive-target');
    if (process.platform !== 'win32') {
      const info = await stat(cacheFile);
      assert.equal(info.mode & 0o777, 0o600);
      const decoyInfo = await lstat(decoyTmp);
      assert.equal(decoyInfo.isSymbolicLink(), true);
    } else {
      assert.equal(await readFile(decoyTmp, 'utf8'), 'decoy-contents');
    }

    const compactedLines = (await readFile(cacheFile, 'utf8')).trim().split(/\r?\n/);
    assert.equal(compactedLines.length, 1);
    const leftover = (await readdir(directory)).filter(
      (name) =>
        name !== 'translations.jsonl.tmp' &&
        name.startsWith('translations.jsonl.') &&
        name.endsWith('.tmp'),
    );
    assert.deepEqual(leftover, []);

    if (process.platform !== 'win32') {
      const symlinkCache = path.join(directory, 'linked.jsonl');
      await symlink(targetFile, symlinkCache);
      const linked = new TranslationCache(symlinkCache, 2, true);
      await assert.rejects(
        () => linked.initialize(),
        (error: unknown) => (error as NodeJS.ErrnoException).code === 'ELOOP',
      );
      await assert.rejects(
        () => linked.set('k', 'v'),
        (error: unknown) => (error as NodeJS.ErrnoException).code === 'ELOOP',
      );
      assert.equal(await readFile(targetFile, 'utf8'), 'sensitive-target');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('initialize skips overlong corrupt lines without failing and keeps trailing newline recovery', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-overlong-'));
  try {
    const cacheFile = path.join(directory, 'translations.jsonl');
    const oversizedLine = JSON.stringify({
      key: 'huge',
      value: 'a'.repeat(8 * 1024 * 1024 + 1024),
      createdAt: '2026-01-01T00:00:00Z',
    });
    const validBefore = JSON.stringify({
      key: 'before',
      value: 'ok-before',
      createdAt: '2026-01-01T00:00:00Z',
    });
    const validAfter = JSON.stringify({
      key: 'after',
      value: 'ok-after',
      createdAt: '2026-01-01T00:00:00Z',
    });
    await writeFile(
      cacheFile,
      validBefore + '\n' + oversizedLine + '\n' + validAfter + '\n' + oversizedLine,
      'utf8',
    );

    const cache = new TranslationCache(cacheFile, 10, true);
    await cache.initialize();
    assert.equal(cache.size, 2);
    assert.equal(cache.get('before'), 'ok-before');
    assert.equal(cache.get('after'), 'ok-after');
    assert.equal(cache.get('huge'), undefined);

    await cache.set('recovered', 'yes');
    const reloaded = new TranslationCache(cacheFile, 10, true);
    await reloaded.initialize();
    assert.equal(reloaded.size, 3);
    assert.equal(reloaded.get('recovered'), 'yes');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('serializes concurrent initialize() and set() without ENOENT or lost writes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-init-race-'));
  try {
    const cacheFile = path.join(directory, 'nested', 'translations.jsonl');
    const cache = new TranslationCache(cacheFile, 10, true);
    await Promise.all([cache.initialize(), cache.set('k1', 'v1')]);
    assert.equal(cache.get('k1'), 'v1');

    const reloaded = new TranslationCache(cacheFile, 10, true);
    await reloaded.initialize();
    assert.equal(reloaded.get('k1'), 'v1');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects symlink cache file on initialize() and set() without touching target', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-symlink-'));
  try {
    const targetFile = path.join(directory, 'target.txt');
    const symlinkCache = path.join(directory, 'linked.jsonl');
    await writeFile(targetFile, 'sensitive-target', 'utf8');
    try {
      await symlink(targetFile, symlinkCache);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
        t.skip('Windows denied symlink creation without elevated/developer privileges');
        return;
      }
      throw error;
    }

    const linked = new TranslationCache(symlinkCache, 2, true);
    await assert.rejects(
      () => linked.initialize(),
      (error: unknown) => (error as NodeJS.ErrnoException).code === 'ELOOP',
    );
    await assert.rejects(
      () => linked.set('k', 'v'),
      (error: unknown) => (error as NodeJS.ErrnoException).code === 'ELOOP',
    );
    assert.equal(await readFile(targetFile, 'utf8'), 'sensitive-target');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
