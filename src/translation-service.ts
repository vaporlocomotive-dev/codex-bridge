import { createHash } from 'node:crypto';
import type { AppConfig } from './config.js';
import type { StructuredRunner } from './app-server-client.js';
import { TranslationCache } from './cache.js';
import {
  buildBatchPrompt,
  translationSchema,
} from './prompt.js';
import { protectPlaceholders, restorePlaceholders, type Placeholder } from './placeholders.js';
import type {
  CodexModel,
  TranslationItem,
  TranslationRequest,
  TranslationResult,
} from './types.js';

export class InputError extends Error {}

export class TranslationQueueFullError extends Error {
  constructor() {
    super('Translation queue is full');
    this.name = 'TranslationQueueFullError';
  }
}

interface QueueEntry<T> {
  item: T;
  resolve: (value: string) => void;
  reject: (error: Error) => void;
}

class MicroBatcher<T> {
  private pending: Array<QueueEntry<T>> = [];
  private timer: NodeJS.Timeout | null = null;
  private readonly activeKeys = new Set<string>();
  private flushSequence = 0;
  private readonly lastFlushedOrder = new Map<string, number>();

  constructor(
    private readonly maxItems: number,
    private readonly windowMs: number,
    private readonly batchKey: (item: T) => string,
    private readonly processBatch: (items: T[]) => Promise<string[]>,
    private readonly maxBatchChars = Number.POSITIVE_INFINITY,
    private readonly estimateItemChars: (item: T) => number = () => 0,
    private readonly maxConcurrentFlushes = 1,
  ) {}

  enqueueMany(items: T[]): Promise<string>[] {
    if (items.length === 0) {
      return [];
    }
    if (this.pending.length + items.length > this.maxItems * 64) {
      throw new TranslationQueueFullError();
    }
    const queued = items.map((item) => {
      let resolve!: (value: string) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<string>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      return { entry: { item, resolve, reject }, promise };
    });
    this.pending.push(...queued.map(({ entry }) => entry));
    this.schedule();
    return queued.map(({ promise }) => promise);
  }

  private schedule(immediate = false): void {
    if (this.pending.length === 0) {
      return;
    }
    if (this.activeKeys.size >= this.maxConcurrentFlushes) {
      return;
    }
    if (this.eligibleKeys().length === 0) {
      return;
    }
    const flushImmediately = immediate || this.eligibleBucketReachesLimit();
    if (this.timer) {
      if (!flushImmediately) {
        return;
      }
      clearTimeout(this.timer);
      this.timer = null;
    }
    const delay = flushImmediately ? 0 : this.windowMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, delay);
  }

  private eligibleBucketReachesLimit(): boolean {
    const checkChars = Number.isFinite(this.maxBatchChars);
    const counts = new Map<string, number>();
    const totals = new Map<string, number>();
    for (const entry of this.pending) {
      const key = this.batchKey(entry.item);
      if (this.activeKeys.has(key)) {
        continue;
      }
      const nextCount = (counts.get(key) ?? 0) + 1;
      if (nextCount >= this.maxItems) {
        return true;
      }
      counts.set(key, nextCount);
      if (checkChars) {
        const nextTotal = (totals.get(key) ?? 0) + this.estimateItemChars(entry.item);
        if (nextTotal >= this.maxBatchChars) {
          return true;
        }
        totals.set(key, nextTotal);
      }
    }
    return false;
  }

  private eligibleKeys(): string[] {
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const entry of this.pending) {
      const key = this.batchKey(entry.item);
      if (this.activeKeys.has(key) || seen.has(key)) {
        continue;
      }
      seen.add(key);
      keys.push(key);
    }
    return keys;
  }

  private takeBatch(key: string): Array<QueueEntry<T>> {
    const entries: Array<QueueEntry<T>> = [];
    const remaining: Array<QueueEntry<T>> = [];
    let batchChars = 0;
    let bucketFull = false;
    for (const entry of this.pending) {
      if (this.batchKey(entry.item) !== key) {
        remaining.push(entry);
        continue;
      }
      if (bucketFull) {
        remaining.push(entry);
        continue;
      }
      const nextChars = this.estimateItemChars(entry.item);
      if (entries.length === 0) {
        entries.push(entry);
        batchChars += nextChars;
        continue;
      }
      if (entries.length >= this.maxItems || batchChars + nextChars > this.maxBatchChars) {
        bucketFull = true;
        remaining.push(entry);
        continue;
      }
      entries.push(entry);
      batchChars += nextChars;
    }
    this.pending = remaining;
    return entries;
  }

  private nextEligibleKey(): string | undefined {
    const keys = this.eligibleKeys();
    if (keys.length === 0) {
      return undefined;
    }
    let chosen = keys[0];
    let chosenOrder = this.lastFlushedOrder.get(chosen!) ?? -1;
    for (let index = 1; index < keys.length; index += 1) {
      const candidate = keys[index]!;
      const order = this.lastFlushedOrder.get(candidate) ?? -1;
      if (order < chosenOrder) {
        chosen = candidate;
        chosenOrder = order;
      }
    }
    return chosen;
  }

  private flush(): void {
    while (this.activeKeys.size < this.maxConcurrentFlushes) {
      const key = this.nextEligibleKey();
      if (key === undefined) {
        return;
      }
      const entries = this.takeBatch(key);
      if (entries.length === 0) {
        return;
      }
      this.lastFlushedOrder.set(key, ++this.flushSequence);
      this.activeKeys.add(key);
      void this.processEntries(key, entries);
    }
  }

  private async processEntries(
    key: string,
    entries: Array<QueueEntry<T>>,
  ): Promise<void> {
    try {
      const results = await this.processBatch(entries.map((entry) => entry.item));
      if (results.length !== entries.length) {
        throw new Error('Codex returned an unexpected translation count');
      }
      entries.forEach((entry, index) => entry.resolve(results[index] as string));
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      entries.forEach((entry) => entry.reject(normalized));
    } finally {
      this.activeKeys.delete(key);
      if (this.pending.length > 0) {
        this.schedule(true);
      } else if (this.activeKeys.size === 0) {
        this.lastFlushedOrder.clear();
      }
    }
  }
}

export class TranslationService {
  private readonly translationBatcher: MicroBatcher<TranslationItem>;
  private readonly inflightTranslations = new Map<string, Promise<string>>();

  constructor(
    private readonly config: AppConfig,
    private readonly runner: StructuredRunner,
    private readonly cache: TranslationCache,
  ) {
    this.translationBatcher = new MicroBatcher(
      config.maxBatchItems,
      config.batchWindowMs,
      (item) => item.model + '\0' + item.runtimeModel,
      (items) => this.processTranslationBatch(items),
      Math.max(config.maxTextChars * 2, 24_000),
      estimateTranslationItemChars,
      Math.max(1, config.maxConcurrentGenerations),
    );
  }

  async listModels(): Promise<CodexModel[]> {
    return (await this.runner.listModels()).filter(
      (model) => /^gpt-5\.6(?:-|$)/i.test(model.model) && model.hidden !== true,
    );
  }

  async translate(
    request: TranslationRequest,
    signal?: AbortSignal,
  ): Promise<TranslationResult> {
    const startedAt = Date.now();
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new InputError('Request body must be an object');
    }
    const texts = normalizeTexts(request.text);
    const source = firstNonEmpty(
      optionalString(request.source, 'source'),
      optionalString(request.source_lang, 'source_lang'),
      this.config.defaultSource,
    );
    const target = firstNonEmpty(
      optionalString(request.target, 'target'),
      optionalString(request.target_lang, 'target_lang'),
      this.config.defaultTarget,
    );
    if (source.length > 64 || target.length > 64) {
      throw new InputError('source and target language must be at most 64 characters');
    }
    const context = normalizeContext(request.context, this.config.maxTextChars);
    const glossary = normalizeGlossary(request.glossary, this.config.maxTextChars);
    const style = optionalString(request.style, 'style')?.trim() || 'natural game dialogue';
    if (style.length > 256) {
      throw new InputError('style must be at most 256 characters');
    }
    const requestedModel = normalizeRequestedModel(request.model);

    const totalChars = texts.reduce((sum, text) => sum + text.length, 0);
    if (totalChars > this.config.maxTextChars) {
      throw new InputError('Text exceeds the configured character limit');
    }
    if (texts.length > this.config.maxBatchItems) {
      throw new InputError('Too many texts in one request');
    }
    throwIfAborted(signal);
    const selectedModel = await waitForSignal(
      this.runner.resolveModel(requestedModel),
      signal,
    );
    throwIfAborted(signal);

    const cached: boolean[] = [];
    const promises: Array<Promise<string> | undefined> = [];
    const newItems = new Map<string, TranslationItem>();
    const keys: Array<string | undefined> = [];
    texts.forEach((text, index) => {
      if (text.trim() === '') {
        cached.push(true);
        promises[index] = Promise.resolve(text);
        return;
      }
      const item = createItem(text, source, target, context, glossary, style, selectedModel);
      const hit = this.cache.get(item.key);
      if (hit !== undefined) {
        cached.push(true);
        promises[index] = Promise.resolve(hit);
        return;
      }
      cached.push(false);
      const existing = this.inflightTranslations.get(item.key);
      if (existing) {
        promises[index] = existing;
        return;
      }
      keys[index] = item.key;
      newItems.set(item.key, item);
    });

    const items = [...newItems.values()];
    const queued = this.translationBatcher.enqueueMany(items);
    items.forEach((item, index) => {
      const queuedPromise = queued[index];
      if (!queuedPromise) {
        throw new Error('Translation queue admission failed');
      }
      const pending = queuedPromise
        .then(async (value) => {
          await this.cache.set(item.key, value);
          return value;
        })
        .finally(() => {
          if (this.inflightTranslations.get(item.key) === pending) {
            this.inflightTranslations.delete(item.key);
          }
        });
      void pending.catch(() => undefined);
      this.inflightTranslations.set(item.key, pending);
    });

    const waits = Array.from({ length: texts.length }, (_, index) => {
      const ready = promises[index];
      if (ready) {
        return ready;
      }
      const key = keys[index];
      const pending = key ? this.inflightTranslations.get(key) : undefined;
      if (!pending) {
        throw new Error('Translation queue admission failed');
      }
      return pending;
    });

    const allWaits = Promise.all(waits);
    void allWaits.catch(() => undefined);

    return {
      translations: await waitForSignal(allWaits, signal),
      cached,
      durationMs: Date.now() - startedAt,
      model: selectedModel.id,
    };
  }

  private async processTranslationBatch(items: TranslationItem[]): Promise<string[]> {
    const first = items[0];
    if (!first) {
      return [];
    }
    return this.withOneRetry(async () => {
      const response = await this.runner.runStructured(
        buildBatchPrompt(items),
        translationSchema(items.length),
        { id: first.model, model: first.runtimeModel },
      );
      const batchInputChars = items.reduce((sum, item) => sum + item.text.length, 0);
      const maxOutputChars = Math.max(this.config.maxTextChars * 4, batchInputChars * 4 + 256);
      const maxRawJsonChars = Math.max(maxOutputChars * 6 + 1024, batchInputChars * 6 + 512);
      if (response.length > maxRawJsonChars) {
        throw new Error('Codex output exceeded the configured safety limit');
      }
      const parsed = parseObject(response);
      const outputs = validateStringArray(parsed.translations, items.length, 'translations');
      const totalDecodedChars = outputs.reduce((sum, entry) => sum + entry.length, 0);
      if (totalDecodedChars > maxOutputChars) {
        throw new Error('Codex output exceeded the configured safety limit');
      }
      return outputs.map((output, index) =>
        restorePlaceholders(output, items[index]?.placeholders ?? []),
      );
    });
  }

  private async withOneRetry<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/invalid JSON|invalid structured|invalid .* array|protected placeholder/i.test(message)) {
        throw error;
      }
      return operation();
    }
  }
}

function waitForSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    const rejected = Promise.reject(abortSignalError(signal));
    void promise.catch(() => undefined);
    return rejected;
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (operation: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', onAbort);
      operation();
    };
    const onAbort = () => finish(() => reject(abortSignalError(signal)));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
    if (signal.aborted) {
      onAbort();
    }
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw abortSignalError(signal);
  }
}

function abortSignalError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('Translation request was cancelled');
}

function normalizeTexts(value: unknown): string[] {
  const texts = Array.isArray(value) ? value : [value];
  if (texts.length === 0 || texts.some((text) => typeof text !== 'string')) {
    throw new InputError('text must be a string or a non-empty string array');
  }
  return texts as string[];
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new InputError(name + ' must be a string');
  }
  return value;
}

function normalizeRequestedModel(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new InputError('model must be a string');
  }
  if (value.length > 256) {
    throw new InputError('model must be at most 256 characters');
  }
  const model = value.trim();
  if (!model) {
    throw new InputError('model must not be empty');
  }
  return model;
}

function normalizeContext(value: unknown, maxTextChars: number): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  const context = Array.isArray(value) ? value : [value];
  if (context.some((entry) => typeof entry !== 'string')) {
    throw new InputError('context must contain only strings');
  }
  const sliced = (context as string[]).slice(-20);
  const totalChars = sliced.reduce((sum, entry) => sum + entry.length, 0);
  if (totalChars > maxTextChars) {
    throw new InputError('context exceeds the configured character limit');
  }
  return sliced;
}

function normalizeGlossary(value: unknown, maxTextChars: number): Record<string, string> {
  if (value === undefined || value === null) {
    return {};
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError('glossary must be an object');
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 200) {
    throw new InputError('glossary supports at most 200 entries');
  }
  let totalChars = 0;
  for (const [term, translated] of entries) {
    if (typeof translated !== 'string') {
      throw new InputError('glossary values must be strings');
    }
    totalChars += term.length + translated.length;
    if (totalChars > maxTextChars) {
      throw new InputError('glossary exceeds the configured character limit');
    }
  }
  return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b))) as Record<string, string>;
}

function estimateTranslationItemChars(item: TranslationItem): number {
  let chars = item.text.length + item.style.length;
  for (const entry of item.context) {
    chars += entry.length;
  }
  for (const [term, translated] of Object.entries(item.glossary)) {
    chars += term.length + translated.length;
  }
  return chars;
}

function firstNonEmpty(...values: Array<string | undefined>): string {
  return values.find((value) => value?.trim())?.trim() ?? '';
}

function createItem(
  text: string,
  source: string,
  target: string,
  context: string[],
  glossary: Record<string, string>,
  style: string,
  selectedModel: CodexModel,
): TranslationItem {
  const protectedText = protectPlaceholders(text);
  const identity = {
    kind: 'translation-v2',
    text,
    source,
    target,
    context,
    glossary,
    style,
    model: selectedModel.model,
  };
  return {
    key: digest(identity),
    model: selectedModel.id,
    runtimeModel: selectedModel.model,
    text: protectedText.text,
    source,
    target,
    context,
    glossary,
    style,
    placeholders: protectedText.placeholders,
  };
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}

function parseObject(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Codex returned invalid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Codex returned an invalid structured response');
  }
  return parsed as Record<string, unknown>;
}

function validateStringArray(value: unknown, count: number, name: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length !== count ||
    value.some((entry) => typeof entry !== 'string')
  ) {
    throw new Error('Codex returned an invalid ' + name + ' array');
  }
  return value as string[];
}
