import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { UnsupportedModelError, type StructuredRunner } from '../src/app-server-client.js';
import { TranslationCache } from '../src/cache.js';
import type { AppConfig } from '../src/config.js';
import { protectPlaceholders, restorePlaceholders } from '../src/placeholders.js';
import {
  InputError,
  TranslationQueueFullError,
  TranslationService,
} from '../src/translation-service.js';
import type { CodexModel, CodexModelSelection } from '../src/types.js';

const TEST_MODELS: CodexModel[] = [
  {
    id: 'gpt-5.6-sol',
    model: 'gpt-5.6-sol',
    displayName: 'GPT-5.6-Sol',
    isDefault: true,
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
    inputModalities: ['text'],
  },
  {
    id: 'gpt-5.6-terra',
    model: 'gpt-5.6-terra',
    displayName: 'GPT-5.6-Terra',
    isDefault: false,
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
    inputModalities: ['text'],
  },
  {
    id: 'gpt-5.6-luna',
    model: 'gpt-5.6-runtime-luna',
    displayName: 'GPT-5.6-Luna',
    isDefault: false,
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
    inputModalities: ['text'],
  },
];

class FakeRunner implements StructuredRunner {
  readonly calls: Array<{ prompt: string; schema: object; model: string }> = [];

  async listModels(): Promise<CodexModel[]> {
    return TEST_MODELS.map((model) => ({ ...model }));
  }

  async resolveModel(requested?: string): Promise<CodexModel> {
    const value = requested && !['codex-bridge', 'codex-translator'].includes(requested)
      ? requested
      : 'gpt-5.6-sol';
    const model = TEST_MODELS.find(
      (entry) => entry.id === value || entry.model === value,
    );
    if (!model) {
      throw new UnsupportedModelError(value, TEST_MODELS.map((entry) => entry.id));
    }
    return { ...model };
  }

  async runStructured(
    prompt: string,
    schema: object,
    selection: CodexModelSelection,
  ): Promise<string> {
    this.calls.push({ prompt, schema, model: selection.model });
    if (prompt.includes('INPUT_JSON:')) {
      const values = JSON.parse(prompt.split('INPUT_JSON:\n')[1] ?? '[]') as Array<{
        source_text: string;
      }>;
      return JSON.stringify({ translations: values.map((value) => '번역:' + value.source_text) });
    }
    throw new Error('Unexpected structured prompt');
  }

  async runText(): Promise<never> {
    throw new Error('Translation tests must not use general text generation');
  }
}

test('micro-batches misses and persists cache hits', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-translation-test-'));
  const config = testConfig(directory);
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const runner = new FakeRunner();
  const service = new TranslationService(config, runner, cache);

  const [first, second] = await Promise.all([
    service.translate({ text: 'こんにちは', source: 'ja', target: 'ko' }),
    service.translate({ text: 'ありがとう', source: 'ja', target: 'ko' }),
  ]);

  assert.equal(first.translations[0], '번역:こんにちは');
  assert.equal(second.translations[0], '번역:ありがとう');
  assert.equal(runner.calls.length, 1);

  const repeated = await service.translate({ text: 'こんにちは', source: 'ja', target: 'ko' });
  assert.deepEqual(repeated.cached, [true]);
  assert.equal(runner.calls.length, 1);

  const reloaded = new TranslationCache(config.cacheFile, 100);
  await reloaded.initialize();
  const afterRestartRunner = new FakeRunner();
  const afterRestart = new TranslationService(config, afterRestartRunner, reloaded);
  const persisted = await afterRestart.translate({ text: 'ありがとう', source: 'ja', target: 'ko' });
  assert.deepEqual(persisted.cached, [true]);
  assert.equal(persisted.model, 'gpt-5.6-sol');
  assert.equal(afterRestartRunner.calls.length, 0);
});

test('separates cache, in-flight work, and micro-batches by resolved model', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-model-test-'));
  const config = testConfig(directory);
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const runner = new FakeRunner();
  const service = new TranslationService(config, runner, cache);

  const [solAlpha, solBeta, terraAlpha] = await Promise.all([
    service.translate({ text: 'Alpha', model: 'gpt-5.6-sol' }),
    service.translate({ text: 'Beta', model: 'gpt-5.6-sol' }),
    service.translate({ text: 'Alpha', model: 'gpt-5.6-terra' }),
  ]);

  assert.equal(solAlpha.model, 'gpt-5.6-sol');
  assert.equal(solBeta.model, 'gpt-5.6-sol');
  assert.equal(terraAlpha.model, 'gpt-5.6-terra');
  assert.deepEqual(runner.calls.map((call) => call.model), [
    'gpt-5.6-sol',
    'gpt-5.6-terra',
  ]);
  assert.match(runner.calls[0]?.prompt ?? '', /Alpha/);
  assert.match(runner.calls[0]?.prompt ?? '', /Beta/);

  const [cachedSol, cachedTerra] = await Promise.all([
    service.translate({ text: 'Alpha', model: 'gpt-5.6-sol' }),
    service.translate({ text: 'Alpha', model: 'gpt-5.6-terra' }),
  ]);
  assert.deepEqual(cachedSol.cached, [true]);
  assert.deepEqual(cachedTerra.cached, [true]);
  assert.equal(runner.calls.length, 2);
});

test('protects and restores game formatting tokens', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-token-test-'));
  const config = testConfig(directory);
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const runner = new FakeRunner();
  const service = new TranslationService(config, runner, cache);

  const source = '<b>{name}</b> HP: %03d\\n[wait]';
  const result = await service.translate({ text: source, source: 'en', target: 'ko' });
  assert.equal(result.translations[0], '번역:' + source);
  assert.match(runner.calls[0]?.prompt ?? '', /__CXPH_/);
});

test('preserves placeholders containing dollar replacement sequences', async () => {
  const inputs = [
    "Cost: %1$'d gold",
    '[price=$$100] {reward:$$50}',
    'Hello {fmt:$`} world',
    '<span data-v="$&">ok</span>',
  ];
  for (const input of inputs) {
    const protectedText = protectPlaceholders(input);
    assert.ok(protectedText.placeholders.length > 0, input);
    assert.equal(restorePlaceholders(protectedText.text, protectedText.placeholders), input);
  }
  assert.throws(
    () => restorePlaceholders('bad __CXPH_0123456789X_0__', []),
    /unknown protected placeholder/i,
  );

  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-dollar-token-test-'));
  const config = testConfig(directory);
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const service = new TranslationService(config, new FakeRunner(), cache);
  const result = await service.translate({ text: inputs, source: 'en', target: 'ko' });
  assert.deepEqual(
    result.translations,
    inputs.map((input) => '번역:' + input),
  );
});

test('rejects oversized and malformed translation inputs', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-limit-test-'));
  const config = { ...testConfig(directory), maxTextChars: 3 };
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const service = new TranslationService(config, new FakeRunner(), cache);

  await assert.rejects(
    service.translate({ text: '1234' }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: ['valid', 1] as unknown as string[] }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', source: 1 as unknown as string }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', style: {} as unknown as string }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', model: 1 as unknown as string }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', model: '' }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', model: 'gpt-5.5-codex' }),
    (error: unknown) => error instanceof UnsupportedModelError,
  );
  await assert.rejects(
    service.translate(null as unknown as Parameters<TranslationService['translate']>[0]),
    (error: unknown) => error instanceof InputError,
  );
});

test('recovers the persistent cache queue after a write failure', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-test-'));
  const cacheDirectory = path.join(directory, 'cache');
  const cacheFile = path.join(cacheDirectory, 'translations.jsonl');
  const cache = new TranslationCache(cacheFile, 100);
  await cache.initialize();

  await rm(cacheDirectory, { recursive: true, force: true });
  await writeFile(cacheDirectory, 'blocks directory creation', 'utf8');
  await assert.rejects(cache.set('first', 'one'));

  await rm(cacheDirectory, { force: true });
  await mkdir(cacheDirectory, { recursive: true });
  await cache.set('second', 'two');
  assert.match(await readFile(cacheFile, 'utf8'), /"key":"second"/);
});

test('protectPlaceholders avoids ReDoS and restorePlaceholders preserves dollar replacement patterns', () => {
  const adversarial = [
    '{' + 'a'.repeat(11_999),
    '%' + '0'.repeat(11_998) + '!',
    '<a'.repeat(6_000),
    '[a'.repeat(6_000),
  ];
  const startedAt = performance.now();
  for (const input of adversarial) {
    const protectedText = protectPlaceholders(input);
    assert.equal(protectedText.placeholders.length, 0);
  }
  assert.ok(performance.now() - startedAt < 500, 'placeholder protection exceeded ReDoS budget');

  const source = '{a:$&} {b:$$5} <tag data="$\'"> %1$s';
  const protectedTokens = protectPlaceholders(source);
  assert.equal(protectedTokens.placeholders.length, 4);
  assert.equal(
    restorePlaceholders(protectedTokens.text, protectedTokens.placeholders),
    source,
  );

  assert.throws(
    () => restorePlaceholders('unexpected __CXPH_0123456789X_0__', []),
    /unknown protected placeholder/i,
  );
});

test('rejects oversized translation metadata and oversized structured model outputs', async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-bounds-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const config = { ...testConfig(directory), maxTextChars: 50 };
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const runner = new FakeRunner();
  const service = new TranslationService(config, runner, cache);

  await assert.rejects(
    service.translate({ text: 'ok', source: 'x'.repeat(65) }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', target: 'x'.repeat(65) }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', style: 'x'.repeat(257) }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', context: ['x'.repeat(51)] }),
    (error: unknown) => error instanceof InputError,
  );
  const largeGlossary: Record<string, string> = {};
  for (let index = 0; index < 201; index += 1) {
    largeGlossary['k' + index] = 'v';
  }
  await assert.rejects(
    service.translate({ text: 'ok', glossary: largeGlossary }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', glossary: { term: 'x'.repeat(50) } }),
    (error: unknown) => error instanceof InputError,
  );

  runner.runStructured = async () => JSON.stringify({ translations: ['x'.repeat(1000)] });
  await assert.rejects(
    service.translate({ text: 'ok' }),
    /exceeded the configured safety limit/i,
  );
});

test('counts decoded output rather than JSON-escaped envelope length against the output limit', async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-escape-limit-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const config = { ...testConfig(directory), maxTextChars: 50 };
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const runner = new FakeRunner();
  const service = new TranslationService(config, runner, cache);

  const escapedTranslation = '\u0001'.repeat(100) + '"'.repeat(10);
  const rawEscaped = JSON.stringify({ translations: [escapedTranslation] });
  assert.ok(
    rawEscaped.length > 528,
    'escaped JSON must exceed the old 2x raw envelope cap',
  );
  runner.runStructured = async () => rawEscaped;
  const result = await service.translate({ text: 'ok', source: 'en', target: 'ko' });
  assert.equal(result.translations[0], escapedTranslation);

  runner.runStructured = async () => JSON.stringify({ translations: ['x'.repeat(1000)] });
  await assert.rejects(
    service.translate({ text: 'other' }),
    /exceeded the configured safety limit/i,
  );
});

test('preserves new cache writes after recovering from a truncated final line', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-trunc-test-'));
  const cacheFile = path.join(directory, 'translations.jsonl');
  await writeFile(
    cacheFile,
    JSON.stringify({ key: 'first', value: 'one', createdAt: '2026-01-01T00:00:00Z' }) +
      '\n{"key":"truncated","val',
    'utf8',
  );

  const cache = new TranslationCache(cacheFile, 100, true);
  await cache.initialize();
  assert.equal(cache.get('first'), 'one');
  await cache.set('second', 'two');

  const reloaded = new TranslationCache(cacheFile, 100, true);
  await reloaded.initialize();
  assert.equal(reloaded.get('first'), 'one');
  assert.equal(reloaded.get('second'), 'two');
});

test('does not corrupt normal percentage phrases while preserving printf format tokens', () => {
  const plainPercentages = [
    'Critical hit rate +50% damage',
    '100% HP restored',
    '50% off today!',
    'You have a 10% chance to win',
    '20% + 10% bonus',
    '10%-20% bonus',
  ];
  for (const text of plainPercentages) {
    const protectedText = protectPlaceholders(text);
    assert.deepEqual(protectedText.placeholders, [], text);
    assert.equal(protectedText.text, text, text);
  }

  const escapedPercent = protectPlaceholders('Progress: 100%%');
  assert.deepEqual(
    escapedPercent.placeholders.map((placeholder) => placeholder.value),
    ['%%'],
  );
  assert.equal(
    restorePlaceholders(escapedPercent.text, escapedPercent.placeholders),
    'Progress: 100%%',
  );

  const printfLine = "HP: %03d / %+05.2f / %-5.2f / %1$s / %1$'d";
  const protectedPrintf = protectPlaceholders(printfLine);
  assert.deepEqual(
    protectedPrintf.placeholders.map((placeholder) => placeholder.value),
    ['%03d', '%+05.2f', '%-5.2f', '%1$s', "%1$'d"],
  );
  assert.equal(
    restorePlaceholders(protectedPrintf.text, protectedPrintf.placeholders),
    printfLine,
  );
});

class BlockingTranslationRunner extends FakeRunner {
  resolveCount = 0;
  readonly started = deferred<void>();
  readonly release = deferred<void>();

  override async resolveModel(requested?: string): Promise<CodexModel> {
    this.resolveCount += 1;
    return super.resolveModel(requested);
  }

  override async runStructured(
    prompt: string,
    schema: object,
    selection: CodexModelSelection,
  ): Promise<string> {
    this.started.resolve();
    await this.release.promise;
    return super.runStructured(prompt, schema, selection);
  }
}

class BlockingModelRunner extends FakeRunner {
  readonly blockedStarted = deferred<void>();
  active = 0;
  maxActive = 0;
  released = false;
  private readonly releasePromise: Promise<void>;
  private resolveRelease!: () => void;

  constructor(private readonly blockedRuntimeModel: string) {
    super();
    this.releasePromise = new Promise<void>((resolve) => {
      this.resolveRelease = resolve;
    });
  }

  release(): void {
    this.released = true;
    this.resolveRelease();
  }

  override async runStructured(
    prompt: string,
    schema: object,
    selection: CodexModelSelection,
  ): Promise<string> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      if (selection.model === this.blockedRuntimeModel && !this.released) {
        this.blockedStarted.resolve();
        await this.releasePromise;
      }
      return await super.runStructured(prompt, schema, selection);
    } finally {
      this.active -= 1;
    }
  }
}

class GatedModelRunner extends FakeRunner {
  active = 0;
  maxActive = 0;
  readonly gates: Array<ReturnType<typeof deferred<void>>> = [];

  override async runStructured(
    prompt: string,
    schema: object,
    selection: CodexModelSelection,
  ): Promise<string> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    const gate = deferred<void>();
    this.gates.push(gate);
    try {
      await gate.promise;
      return await super.runStructured(prompt, schema, selection);
    } finally {
      this.active -= 1;
    }
  }
}

class SharedRuntimeModelRunner extends FakeRunner {
  override async resolveModel(requested?: string): Promise<CodexModel> {
    if (requested === 'gpt-5.6-public-a' || requested === 'gpt-5.6-public-b') {
      return {
        id: requested,
        model: 'gpt-5.6-shared-runtime',
        displayName: requested,
        isDefault: false,
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
        inputModalities: ['text'],
      };
    }
    return super.resolveModel(requested);
  }
}

test('does not block another model behind a stalled translation batch', async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-model-concurrency-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const config = { ...testConfig(directory), maxConcurrentGenerations: 2, batchWindowMs: 1 };
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const runner = new BlockingModelRunner('gpt-5.6-sol');
  const service = new TranslationService(config, runner, cache);

  const solPromise = service.translate({ text: 'Sol text', model: 'gpt-5.6-sol' });
  await withTimeout(runner.blockedStarted.promise, 'blocked sol batch did not start');
  const terra = await withTimeout(
    service.translate({ text: 'Terra text', model: 'gpt-5.6-terra' }),
    'terra translation waited behind the blocked sol batch',
  );
  assert.equal(terra.translations[0], '번역:Terra text');
  assert.equal(terra.model, 'gpt-5.6-terra');
  assert.equal(runner.released, false);
  assert.equal(runner.maxActive, 2);
  runner.release();
  const sol = await withTimeout(solPromise, 'sol translation did not finish after release');
  assert.equal(sol.translations[0], '번역:Sol text');
  assert.equal(sol.model, 'gpt-5.6-sol');
});

test('bounds concurrent model flushes by maxConcurrentGenerations', async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-flush-bound-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const config = { ...testConfig(directory), maxConcurrentGenerations: 2, batchWindowMs: 1 };
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const runner = new GatedModelRunner();
  const service = new TranslationService(config, runner, cache);

  const pending = [
    service.translate({ text: 'Alpha', model: 'gpt-5.6-sol' }),
    service.translate({ text: 'Beta', model: 'gpt-5.6-terra' }),
    service.translate({ text: 'Gamma', model: 'gpt-5.6-luna' }),
  ];
  await eventually(() => runner.gates.length >= 2);
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  assert.equal(runner.gates.length, 2);
  assert.equal(runner.maxActive, 2);
  runner.gates[0]?.resolve();
  await eventually(() => runner.gates.length >= 3);
  assert.equal(runner.maxActive, 2);
  for (const gate of runner.gates) {
    gate.resolve();
  }
  const results = await withTimeout(Promise.all(pending), 'translations did not finish');
  assert.deepEqual(
    results.map((result) => result.translations[0]).sort(),
    ['번역:Alpha', '번역:Beta', '번역:Gamma'],
  );
  assert.equal(runner.calls.length, 3);
});

test('separates batches for distinct public model IDs sharing one runtime model', async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-shared-runtime-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const config = { ...testConfig(directory), maxConcurrentGenerations: 2, batchWindowMs: 1 };
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const runner = new SharedRuntimeModelRunner();
  const service = new TranslationService(config, runner, cache);

  const [alpha, beta] = await withTimeout(
    Promise.all([
      service.translate({
        text: 'Alpha',
        model: 'gpt-5.6-public-a',
        source: 'en',
        target: 'ko',
      }),
      service.translate({
        text: 'Beta',
        model: 'gpt-5.6-public-b',
        source: 'en',
        target: 'ko',
      }),
    ]),
    'shared runtime model translations did not finish',
  );
  assert.equal(alpha.model, 'gpt-5.6-public-a');
  assert.equal(beta.model, 'gpt-5.6-public-b');
  assert.equal(runner.calls.length, 2);
  assert.ok(
    runner.calls.some((call) => call.prompt.includes('Alpha') && !call.prompt.includes('Beta')),
  );
  assert.ok(
    runner.calls.some((call) => call.prompt.includes('Beta') && !call.prompt.includes('Alpha')),
  );
});

test('deduplicates repeated texts within a single translation request', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-dedupe-test-'));
  try {
    const config = testConfig(directory);
    const cache = new TranslationCache(config.cacheFile, 100);
    await cache.initialize();
    const runner = new FakeRunner();
    const service = new TranslationService(config, runner, cache);

    const result = await service.translate({
      text: ['Same line', 'Unique line', 'Same line'],
      source: 'en',
      target: 'ko',
    });

    assert.deepEqual(result.translations, [
      '번역:Same line',
      '번역:Unique line',
      '번역:Same line',
    ]);
    assert.deepEqual(result.cached, [false, false, false]);
    assert.equal(runner.calls.length, 1);
    const payload = JSON.parse(runner.calls[0]?.prompt.split('INPUT_JSON:\n')[1] ?? '[]') as Array<{
      source_text: string;
    }>;
    assert.deepEqual(
      payload.map((entry) => entry.source_text),
      ['Same line', 'Unique line'],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects a multi-text miss atomically when the translation queue lacks capacity', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-queue-test-'));
  try {
    const config = { ...testConfig(directory), maxBatchItems: 2, batchWindowMs: 1 };
    const cache = new TranslationCache(config.cacheFile, 1_000);
    await cache.initialize();
    const runner = new BlockingTranslationRunner();
    const service = new TranslationService(config, runner, cache);

    const active = service.translate({ text: 'active' });
    await runner.started.promise;
    const pending = Array.from({ length: 127 }, (_, index) =>
      service.translate({ text: 'pending-' + index }));
    await eventually(() => runner.resolveCount >= 128);
    await new Promise<void>((resolve) => setImmediate(resolve));

    await assert.rejects(
      service.translate({ text: ['atomic-a', 'atomic-b'] }),
      (error: unknown) => error instanceof TranslationQueueFullError,
    );

    runner.release.resolve();
    await Promise.all([active, ...pending]);
    assert.ok(runner.calls.every((call) => !/atomic-a|atomic-b/.test(call.prompt)));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('cancels only the caller wait while shared translation work completes and caches', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cancel-test-'));
  try {
    const config = testConfig(directory);
    const cache = new TranslationCache(config.cacheFile, 100);
    await cache.initialize();
    const runner = new BlockingTranslationRunner();
    const service = new TranslationService(config, runner, cache);
    const controller = new AbortController();

    const cancelled = service.translate({ text: 'shared' }, controller.signal);
    await runner.started.promise;
    controller.abort(new Error('caller stopped waiting'));
    await assert.rejects(cancelled, /caller stopped waiting/);

    runner.release.resolve();
    const joined = await service.translate({ text: 'shared' });
    assert.deepEqual(joined.cached, [false]);
    assert.deepEqual(joined.translations, ['번역:shared']);

    const cached = await service.translate({ text: 'shared' });
    assert.deepEqual(cached.cached, [true]);
    assert.equal(runner.calls.length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('splits concurrent large translation items across batches when aggregate chars exceed maxBatchChars while admitting a single max-sized item', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-batch-chars-test-'));
  try {
    const config = { ...testConfig(directory), maxTextChars: 10_000, maxBatchItems: 8, batchWindowMs: 10 };
    const cache = new TranslationCache(config.cacheFile, 100);
    await cache.initialize();
    const runner = new FakeRunner();
    const service = new TranslationService(config, runner, cache);

    // Default maxBatchChars = Math.max(10_000 * 2, 24_000) = 24_000.
    // Three 9,000-char items sum to > 27,000 chars: first two fit in batch 1, third splits into batch 2.
    const largeA = 'A'.repeat(9_000);
    const largeB = 'B'.repeat(9_000);
    const largeC = 'C'.repeat(9_000);
    const [resA, resB, resC] = await Promise.all([
      service.translate({ text: largeA, source: 'en', target: 'ko' }),
      service.translate({ text: largeB, source: 'en', target: 'ko' }),
      service.translate({ text: largeC, source: 'en', target: 'ko' }),
    ]);

    assert.equal(resA.translations[0], '번역:' + largeA);
    assert.equal(resB.translations[0], '번역:' + largeB);
    assert.equal(resC.translations[0], '번역:' + largeC);
    assert.equal(runner.calls.length, 2);

    const firstPayload = JSON.parse(
      runner.calls[0]?.prompt.split('INPUT_JSON:\n')[1] ?? '[]',
    ) as Array<{ source_text: string }>;
    const secondPayload = JSON.parse(
      runner.calls[1]?.prompt.split('INPUT_JSON:\n')[1] ?? '[]',
    ) as Array<{ source_text: string }>;
    assert.equal(firstPayload.length, 2);
    assert.equal(secondPayload.length, 1);

    // A single max-sized item whose combined text + context + glossary exceeds 24,000 chars
    // must still be admitted and processed in its own batch alongside another concurrent item.
    const maxSizedText = 'M'.repeat(10_000);
    const maxContext = ['X'.repeat(10_000)];
    const maxGlossary = { term: 'G'.repeat(9_996) };
    const smallNext = 'small-follow-up';
    const [maxRes, smallRes] = await Promise.all([
      service.translate({
        text: maxSizedText,
        context: maxContext,
        glossary: maxGlossary,
        source: 'en',
        target: 'ko',
      }),
      service.translate({ text: smallNext, source: 'en', target: 'ko' }),
    ]);
    assert.equal(maxRes.translations[0], '번역:' + maxSizedText);
    assert.equal(smallRes.translations[0], '번역:' + smallNext);
    assert.equal(runner.calls.length, 4);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rotates eligible model keys round-robin so sustained bursts do not starve another model', async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-fair-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const models: CodexModel[] = [
    {
      id: 'gpt-5.6-a',
      model: 'gpt-5.6-a',
      displayName: 'GPT-5.6 A',
      isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
    },
    {
      id: 'gpt-5.6-b',
      model: 'gpt-5.6-b',
      displayName: 'GPT-5.6 B',
      isDefault: false,
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
    },
    {
      id: 'gpt-5.6-c',
      model: 'gpt-5.6-c',
      displayName: 'GPT-5.6 C',
      isDefault: false,
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
    },
  ];
  const order: string[] = [];
  const gates = [deferred<void>(), deferred<void>(), deferred<void>(), deferred<void>()];
  let callIndex = 0;

  const runner: StructuredRunner = {
    async listModels() {
      return models;
    },
    async resolveModel(requested) {
      return models.find((m) => m.id === requested) ?? models[0]!;
    },
    async runStructured(_prompt, _schema, selection) {
      const idx = callIndex++;
      order.push(selection.id);
      const gate = gates[idx];
      if (gate) {
        await gate.promise;
      }
      return JSON.stringify({ translations: ['ok-' + idx] });
    },
    async runText() {
      throw new Error('unused');
    },
  };

  const config = {
    ...testConfig(directory),
    maxBatchItems: 1,
    maxConcurrentGenerations: 1,
    batchWindowMs: 0,
    cachePersistent: false,
  };
  const cache = new TranslationCache(config.cacheFile, 100, false);
  await cache.initialize();
  const service = new TranslationService(config, runner, cache);

  // Queue two items for Model A (overflowing maxBatchItems=1) and one each for Model B and C.
  const a1 = service.translate({ text: 'a1', model: 'gpt-5.6-a' });
  const a2 = service.translate({ text: 'a2', model: 'gpt-5.6-a' });
  const b1 = service.translate({ text: 'b1', model: 'gpt-5.6-b' });
  const c1 = service.translate({ text: 'c1', model: 'gpt-5.6-c' });

  for (let i = 0; i < 50 && order.length < 1; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(order[0], 'gpt-5.6-a');
  gates[0]!.resolve();

  // Next flush must pick Model B, then Model C (even after B drains), before returning to A.
  for (let i = 0; i < 50 && order.length < 2; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(order[1], 'gpt-5.6-b');
  gates[1]!.resolve();

  for (let i = 0; i < 50 && order.length < 3; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(order[2], 'gpt-5.6-c');
  gates[2]!.resolve();

  for (let i = 0; i < 50 && order.length < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(order[3], 'gpt-5.6-a');
  gates[3]!.resolve();

  await Promise.all([a1, a2, b1, c1]);
});

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value?: T | PromiseLike<T>) => void;
} {
  let resolve!: (value?: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise as (value?: T | PromiseLike<T>) => void;
  });
  return { promise, resolve };
}

async function eventually(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  if (predicate()) {
    return;
  }
  assert.fail('Condition was not met before the test deadline');
}

async function withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 5_000);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function testConfig(directory: string): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDirectory: directory,
    runtimeDirectory: path.join(directory, 'runtime'),
    cacheFile: path.join(directory, 'cache.jsonl'),
    tokenFile: path.join(directory, 'token.txt'),
    noAuth: false,
    reasoningEffort: 'low',
    requestTimeoutMs: 10_000,
    bodyLimitBytes: 100_000,
    maxTextChars: 10_000,
    maxBatchItems: 8,
    maxConcurrentGenerations: 2,
    batchWindowMs: 10,
    cacheMaxEntries: 100,
    cachePersistent: true,
    defaultSource: 'auto',
    defaultTarget: 'ko',
  };
}
