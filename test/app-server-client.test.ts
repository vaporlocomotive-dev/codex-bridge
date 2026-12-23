import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  appServerStartupTimeoutMs,
  assertReasoningEffortSupported,
  attachRedactedStderrLogger,
  buildCodexChildEnv,
  CodexAppServerClient,
  CodexAuthenticationError,
  CodexCancelledError,
  CodexContextLengthError,
  CodexPolicyError,
  CodexProtocolError,
  CodexRateLimitError,
  CodexRequestTimeoutError,
  CodexTurnTimeoutError,
  CodexUpstreamError,
  collectGpt56ModelCatalog,
  ModelUnavailableError,
  normalizeGpt56Models,
  resolveGpt56Model,
  UnsupportedModelError,
} from '../src/app-server-client.js';
import type { AppConfig } from '../src/config.js';
import {
  BRIDGE_BASE_INSTRUCTIONS,
  BRIDGE_DEVELOPER_INSTRUCTIONS,
  TRANSLATOR_BASE_INSTRUCTIONS,
  TRANSLATOR_DEVELOPER_INSTRUCTIONS,
} from '../src/prompt.js';
import type { CodexModel } from '../src/types.js';

const RAW_MODELS = [
  {
    id: 'gpt-5.6-sol',
    model: 'gpt-5.6-sol',
    displayName: 'GPT-5.6-Sol',
    description: 'Default model',
    isDefault: true,
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Fast' },
      { reasoningEffort: 'high', description: 'Careful' },
    ],
    inputModalities: ['text', 'image'],
  },
  {
    id: 'gpt-5.6-terra',
    model: 'gpt-5.6-terra',
    displayName: 'GPT-5.6-Terra',
    isDefault: false,
    supportedReasoningEfforts: [],
  },
  {
    id: 'gpt-5.6-luna',
    model: 'gpt-5.6-luna',
    displayName: 'GPT-5.6-Luna',
    isDefault: false,
    supportedReasoningEfforts: [],
  },
  {
    id: 'gpt-5.5-codex',
    model: 'gpt-5.5-codex',
    displayName: 'GPT-5.5-Codex',
    isDefault: false,
  },
  {
    id: 'gpt-5.6-hidden',
    model: 'gpt-5.6-hidden',
    displayName: 'Hidden GPT-5.6',
    hidden: true,
    isDefault: false,
  },
  { id: '', model: '' },
  null,
];

test('normalizes the App Server catalog to unique GPT-5.6 models', () => {
  const models = normalizeGpt56Models([...RAW_MODELS, RAW_MODELS[0]]);

  assert.deepEqual(models.map((model) => model.id), [
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
  ]);
  assert.equal(models[0]?.model, 'gpt-5.6-sol');
  assert.equal(models[0]?.displayName, 'GPT-5.6-Sol');
  assert.deepEqual(models[0]?.supportedReasoningEfforts, [
    { reasoningEffort: 'low', description: 'Fast' },
    { reasoningEffort: 'high', description: 'Careful' },
  ]);
  assert.deepEqual(models[0]?.inputModalities, ['text', 'image']);
});

test('collects paginated model pages, deduplicates entries, and stops cursor loops', async () => {
  const cursors: Array<string | undefined> = [];
  const models = await collectGpt56ModelCatalog(async (cursor) => {
    cursors.push(cursor);
    if (cursor === undefined) {
      return { data: [RAW_MODELS[0], RAW_MODELS[3]], nextCursor: 'page-2' };
    }
    if (cursor === 'page-2') {
      return { data: [RAW_MODELS[1], RAW_MODELS[0]], nextCursor: 'page-3' };
    }
    return { data: [RAW_MODELS[2]], nextCursor: 'page-3' };
  });

  assert.deepEqual(cursors, [undefined, 'page-2', 'page-3']);
  assert.deepEqual(models.map((model) => model.id), [
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
  ]);
  await assert.rejects(
    collectGpt56ModelCatalog(async () => ({ data: null })),
    /invalid model catalog/,
  );
});

test('resolves explicit models, the compatibility alias, and configured defaults', () => {
  const models = normalizeGpt56Models(RAW_MODELS);

  assert.equal(resolveGpt56Model(models).id, 'gpt-5.6-sol');
  assert.equal(resolveGpt56Model(models, 'gpt-5.6-luna').id, 'gpt-5.6-luna');
  assert.equal(resolveGpt56Model(models, 'GPT-5.6-TERRA').id, 'gpt-5.6-terra');
  assert.equal(resolveGpt56Model(models, undefined, 'gpt-5.6-terra').id, 'gpt-5.6-terra');
  assert.equal(
    resolveGpt56Model(models, 'codex-bridge', 'gpt-5.6-terra').id,
    'gpt-5.6-terra',
  );
  assert.equal(
    resolveGpt56Model(models, 'codex-translator', 'gpt-5.6-luna').id,
    'gpt-5.6-luna',
  );
  assert.equal(
    resolveGpt56Model(models, 'codex-translator', 'codex-translator').id,
    'gpt-5.6-sol',
  );
  assert.equal(
    resolveGpt56Model(models.map((model) => ({ ...model, isDefault: false }))).id,
    'gpt-5.6-sol',
  );
});

test('prefers a public ID over a colliding runtime model name', () => {
  const models = normalizeGpt56Models([
    {
      id: 'gpt-5.6-public-a',
      model: 'gpt-5.6-runtime-b',
      displayName: 'Public A',
      isDefault: true,
    },
    {
      id: 'gpt-5.6-runtime-b',
      model: 'gpt-5.6-runtime-c',
      displayName: 'Public B',
      isDefault: false,
    },
  ]);

  assert.equal(resolveGpt56Model(models, 'gpt-5.6-public-a').model, 'gpt-5.6-runtime-b');
  assert.equal(resolveGpt56Model(models, 'gpt-5.6-runtime-b').id, 'gpt-5.6-runtime-b');
  assert.equal(resolveGpt56Model(models, 'gpt-5.6-runtime-b').model, 'gpt-5.6-runtime-c');
});

test('rejects unknown requests, unavailable configured models, and empty catalogs', () => {
  const models = normalizeGpt56Models(RAW_MODELS);

  assert.throws(
    () => resolveGpt56Model(models, 'gpt-5.5-codex'),
    UnsupportedModelError,
  );
  assert.throws(
    () => resolveGpt56Model(models, 'gpt-5.6-unknown'),
    UnsupportedModelError,
  );
  assert.throws(() => resolveGpt56Model(models, ''), UnsupportedModelError);
  assert.throws(
    () => resolveGpt56Model(models, undefined, 'gpt-5.6-unknown'),
    ModelUnavailableError,
  );
  assert.throws(() => resolveGpt56Model([]), ModelUnavailableError);
});

test('checks configured reasoning effort against the selected model catalog entry', () => {
  const model = normalizeGpt56Models(RAW_MODELS)[0];
  assert.ok(model);
  assert.doesNotThrow(() => assertReasoningEffortSupported(model, 'low'));
  assert.throws(
    () => assertReasoningEffortSupported(model, 'minimal'),
    ModelUnavailableError,
  );
});

test('passes request instructions and reasoning to the correct App Server fields', async () => {
  const client = new CodexAppServerClient(
    clientConfig({ reasoningEffort: 'none' }),
    () => undefined,
  );
  const selected = normalizeGpt56Models(RAW_MODELS)[0];
  assert.ok(selected);
  const model = selected as CodexModel;
  client.resolveModel = async () => model;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const sequence: string[] = [];
  const harness = client as unknown as {
    request(
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number,
    ): Promise<unknown>;
    waitForTurn(): Promise<{ content: string; usage: null }>;
  };
  harness.request = async (method, params) => {
    sequence.push(method);
    calls.push({ method, params });
    return method === 'thread/start' ? { thread: { id: 'thread-test' } } : {};
  };
  harness.waitForTurn = async () => {
    sequence.push('waitForTurn');
    return { content: 'OK', usage: null };
  };

  let ready = false;
  const historyItems = [
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'Earlier question' }],
    },
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Earlier answer' }],
    },
  ];
  const result = await client.runText(
    'Hello',
    { id: model.id, model: model.model },
    {
      developerInstructions: 'Preserve the requested format.',
      historyItems,
      reasoningEffort: 'high',
      systemInstructions: 'Translate only into Korean.',
      onReady: () => {
        sequence.push('onReady');
        ready = true;
      },
    },
  );
  assert.deepEqual(result, { content: 'OK', usage: null });
  assert.equal(ready, true);
  assert.deepEqual(sequence.slice(0, 6), [
    'thread/start',
    'thread/inject_items',
    'onReady',
    'waitForTurn',
    'turn/start',
    'thread/unsubscribe',
  ]);
  const threadStart = calls.find((call) => call.method === 'thread/start');
  const baseInstructions = threadStart?.params.baseInstructions;
  const developerInstructions = threadStart?.params.developerInstructions;
  assert.equal(typeof baseInstructions, 'string');
  assert.equal(typeof developerInstructions, 'string');
  assert.match(baseInstructions as string, /Translate only into Korean\./);
  assert.match(developerInstructions as string, /Preserve the requested format\./);
  assert.ok((baseInstructions as string).endsWith(BRIDGE_BASE_INSTRUCTIONS));
  assert.ok((developerInstructions as string).endsWith(BRIDGE_DEVELOPER_INSTRUCTIONS));
  assert.ok(
    (baseInstructions as string).indexOf('Translate only into Korean.') <
      (baseInstructions as string).indexOf(BRIDGE_BASE_INSTRUCTIONS),
  );
  assert.ok(
    (developerInstructions as string).indexOf('Preserve the requested format.') <
      (developerInstructions as string).indexOf(BRIDGE_DEVELOPER_INSTRUCTIONS),
  );
  const injectItems = calls.find((call) => call.method === 'thread/inject_items');
  assert.deepEqual(injectItems?.params.items, historyItems);
  assert.deepEqual(
    (injectItems?.params.items as Array<{ role: string }>).map((item) => item.role),
    ['user', 'assistant'],
  );
  const turnStart = calls.find((call) => call.method === 'turn/start');
  assert.equal(turnStart?.params.effort, 'high');
  assert.equal(
    threadStart?.params.effort,
    undefined,
  );
  assert.equal(threadStart?.params.approvalPolicy, 'never');
  assert.equal(threadStart?.params.sandbox, 'read-only');
  assert.equal(threadStart?.params.ephemeral, true);
  assert.equal(threadStart?.params.cwd, process.cwd());
  const threadConfig = threadStart?.params.config as {
    web_search?: unknown;
    mcp_servers?: unknown;
    features?: Record<string, unknown>;
  };
  assert.equal(threadConfig.web_search, 'disabled');
  assert.deepEqual(threadConfig.mcp_servers, {});
  assert.ok(Object.keys(threadConfig.features ?? {}).length >= 14);
  assert.ok(Object.values(threadConfig.features ?? {}).every((value) => value === false));
  assert.equal(turnStart?.params.approvalPolicy, 'never');
  assert.deepEqual(turnStart?.params.sandboxPolicy, {
    type: 'readOnly',
    networkAccess: false,
  });

  calls.length = 0;
  await client.runText(
    'Hello',
    { id: model.id, model: model.model },
    {},
  );
  assert.equal(
    calls.find((call) => call.method === 'turn/start')?.params.effort,
    'low',
  );

  calls.length = 0;
  await client.runStructured(
    'Translate this',
    { type: 'object' },
    { id: model.id, model: model.model },
  );
  const structuredThreadStart = calls.find((call) => call.method === 'thread/start');
  assert.equal(structuredThreadStart?.params.baseInstructions, TRANSLATOR_BASE_INSTRUCTIONS);
  assert.equal(
    structuredThreadStart?.params.developerInstructions,
    TRANSLATOR_DEVELOPER_INSTRUCTIONS,
  );
  assert.equal(calls.some((call) => call.method === 'thread/inject_items'), false);

  calls.length = 0;
  ready = false;
  await assert.rejects(
    client.runText(
      'Hello',
      { id: model.id, model: model.model },
      { reasoningEffort: 'none', onReady: () => { ready = true; } },
    ),
    ModelUnavailableError,
  );
  assert.equal(calls.length, 0);
  assert.equal(ready, false);

  calls.length = 0;
  await assert.rejects(
    client.runText(
      'Hello',
      { id: model.id, model: model.model },
      { reasoningEffort: 'ultra', onReady: () => { ready = true; } },
    ),
    ModelUnavailableError,
  );
  assert.equal(calls.length, 0);
  assert.equal(ready, false);
});

test('does not mark a request ready when sanitized history injection fails', async () => {
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  const selected = normalizeGpt56Models(RAW_MODELS)[0];
  assert.ok(selected);
  const model = selected as CodexModel;
  client.resolveModel = async () => model;
  const calls: string[] = [];
  const harness = client as unknown as {
    request(
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number,
    ): Promise<unknown>;
    waitForTurn(): Promise<{ content: string; usage: null }>;
  };
  harness.request = async (method) => {
    calls.push(method);
    if (method === 'thread/start') {
      return { thread: { id: 'thread-inject-failure' } };
    }
    if (method === 'thread/inject_items') {
      throw new Error('synthetic history injection failure');
    }
    return {};
  };
  harness.waitForTurn = async () => {
    assert.fail('waitForTurn must not start before history injection succeeds');
  };

  let ready = false;
  await assert.rejects(
    client.runText(
      'Hello',
      { id: model.id, model: model.model },
      {
        historyItems: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Earlier question' }],
          },
        ],
        onReady: () => { ready = true; },
      },
    ),
    /synthetic history injection failure/,
  );
  assert.equal(ready, false);
  assert.deepEqual(calls, ['thread/start', 'thread/inject_items', 'thread/unsubscribe']);
  assert.equal(calls.includes('turn/start'), false);
});

test('allows slow App Server startup to use the configured request timeout', () => {
  assert.equal(appServerStartupTimeoutMs(10_000), 20_000);
  assert.equal(appServerStartupTimeoutMs(180_000), 180_000);
});

test('buildCodexChildEnv strips unrelated secrets and preserves allowed runtime variables', () => {
  const childEnv = buildCodexChildEnv({
    Path: 'C:\\Windows\\System32',
    SystemRoot: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\alice',
    HOME: '/home/alice',
    HTTPS_PROXY: 'http://127.0.0.1:8080',
    CODEX_HOME: 'C:\\Users\\alice\\.codex',
    CODEX_BRIDGE_TOKEN: 'secret-bridge-token',
    CODEX_TRANSLATOR_TOKEN: 'secret-legacy-token',
    OPENAI_API_KEY: 'sk-secret',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    GH_TOKEN: 'ghp_secret',
    GITHUB_TOKEN: 'ghp_secret_2',
    NODE_OPTIONS: '--require evil.js',
    UNRELATED_SECRET: 'must-not-leak',
  });

  assert.equal(childEnv.Path, 'C:\\Windows\\System32');
  assert.equal(childEnv.SystemRoot, 'C:\\Windows');
  assert.equal(childEnv.USERPROFILE, 'C:\\Users\\alice');
  assert.equal(childEnv.HOME, '/home/alice');
  assert.equal(childEnv.HTTPS_PROXY, 'http://127.0.0.1:8080');
  assert.equal(childEnv.CODEX_HOME, 'C:\\Users\\alice\\.codex');
  assert.equal(childEnv.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, 'codex_bridge');

  for (const forbidden of [
    'CODEX_BRIDGE_TOKEN',
    'CODEX_TRANSLATOR_TOKEN',
    'OPENAI_API_KEY',
    'AWS_SECRET_ACCESS_KEY',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'NODE_OPTIONS',
    'UNRELATED_SECRET',
  ]) {
    assert.equal(childEnv[forbidden], undefined, forbidden + ' must not be inherited');
  }
});

test('declines all App Server approval/elicitation/tool-input requests and rejects unknown methods', () => {
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  const sent: Array<Record<string, unknown>> = [];
  const internals = client as unknown as {
    send(message: Record<string, unknown>): void;
    handleServerRequest(message: { id: number; method: string }): void;
  };
  internals.send = (message) => {
    sent.push(message);
  };

  internals.handleServerRequest({ id: 1, method: 'item/commandExecution/requestApproval' });
  internals.handleServerRequest({ id: 2, method: 'item/permissions/requestApproval' });
  internals.handleServerRequest({ id: 3, method: 'mcpServer/elicitation/request' });
  internals.handleServerRequest({ id: 4, method: 'item/tool/requestUserInput' });
  internals.handleServerRequest({ id: 5, method: 'unknown/serverMethod' });

  assert.deepEqual(sent, [
    { id: 1, result: { decision: 'decline' } },
    { id: 2, result: { permissions: {}, scope: 'turn' } },
    { id: 3, result: { action: 'decline', content: null } },
    { id: 4, result: { answers: {} } },
    { id: 5, error: { code: -32601, message: 'Client does not support unknown/serverMethod' } },
  ]);
});

test('sanitizes getStatus errors when App Server startup fails', async () => {
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  const internals = client as unknown as {
    ensureStarted(): Promise<void>;
  };
  internals.ensureStarted = async () => {
    throw new Error('Failed with Bearer secret-abc at C:\\Users\\alice\\.codex\\auth.json');
  };

  const status = await client.getStatus();
  assert.equal(status.ready, false);
  assert.doesNotMatch(status.error ?? '', /secret-abc|alice|auth\.json/);
  assert.match(status.error ?? '', /\[REDACTED\]/);
  assert.match(status.error ?? '', /\[path\]/);
});

test('passes threadId and turnId to turn/interrupt on abort, timeout, and delta failure', async () => {
  const selected = normalizeGpt56Models(RAW_MODELS)[0];
  assert.ok(selected);
  const model = selected as CodexModel;

  // 1) Abort after turn/start returns turn.id -> sends turn/interrupt once with threadId + turnId
  {
    const client = new CodexAppServerClient(clientConfig(), () => undefined);
    client.resolveModel = async () => model;
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const harness = client as unknown as {
      request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
    };
    const abortController = new AbortController();
    harness.request = async (method, params) => {
      calls.push({ method, params });
      if (method === 'thread/start') {
        return { thread: { id: 'thread-abort' } };
      }
      if (method === 'turn/start') {
        queueMicrotask(() => abortController.abort());
        return { turn: { id: 'turn-abort-1' } };
      }
      return {};
    };

    await assert.rejects(
      client.runText(
        'Hello',
        { id: model.id, model: model.model },
        { signal: abortController.signal },
      ),
      /cancelled/,
    );
    const interrupts = calls.filter((call) => call.method === 'turn/interrupt');
    assert.deepEqual(interrupts, [
      { method: 'turn/interrupt', params: { threadId: 'thread-abort', turnId: 'turn-abort-1' } },
    ]);
    assert.ok(calls.some((call) => call.method === 'thread/unsubscribe'));
  }

  // 2) Abort while turn/start is in flight -> rejects promptly and interrupts once turnId resolves
  {
    const client = new CodexAppServerClient(clientConfig(), () => undefined);
    client.resolveModel = async () => model;
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let resolveTurnStart!: (value: unknown) => void;
    const turnStartPending = new Promise((resolve) => {
      resolveTurnStart = resolve;
    });
    const harness = client as unknown as {
      request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
    };
    const abortController = new AbortController();
    harness.request = async (method, params) => {
      calls.push({ method, params });
      if (method === 'thread/start') {
        return { thread: { id: 'thread-inflight' } };
      }
      if (method === 'turn/start') {
        queueMicrotask(() => abortController.abort());
        return turnStartPending;
      }
      return {};
    };

    await assert.rejects(
      client.runText(
        'Hello',
        { id: model.id, model: model.model },
        { signal: abortController.signal },
      ),
      /cancelled/,
    );
    assert.equal(calls.filter((call) => call.method === 'turn/interrupt').length, 0);

    resolveTurnStart({ turn: { id: 'turn-late-1' } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const interrupts = calls.filter((call) => call.method === 'turn/interrupt');
    assert.deepEqual(interrupts, [
      { method: 'turn/interrupt', params: { threadId: 'thread-inflight', turnId: 'turn-late-1' } },
    ]);
  }

  // 3) onDelta throws after turn/started delivers turnId -> interrupts once with turnId
  {
    const client = new CodexAppServerClient(clientConfig(), () => undefined);
    client.resolveModel = async () => model;
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const harness = client as unknown as {
      request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
      handleNotification(method: string, params: Record<string, unknown>): void;
    };
    harness.request = async (method, params) => {
      calls.push({ method, params });
      if (method === 'thread/start') {
        return { thread: { id: 'thread-delta' } };
      }
      if (method === 'turn/start') {
        queueMicrotask(() => {
          harness.handleNotification('turn/started', {
            threadId: 'thread-delta',
            turn: { id: 'turn-delta-1' },
          });
          harness.handleNotification('item/started', {
            threadId: 'thread-delta',
            turnId: 'turn-delta-1',
            item: { type: 'agentMessage', id: 'msg-1', phase: 'final_answer' },
          });
          harness.handleNotification('item/agentMessage/delta', {
            threadId: 'thread-delta',
            turnId: 'turn-delta-1',
            itemId: 'msg-1',
            delta: 'boom',
          });
        });
        return { turn: { id: 'turn-delta-1' } };
      }
      return {};
    };

    await assert.rejects(
      client.runText(
        'Hello',
        { id: model.id, model: model.model },
        {
          onDelta: () => {
            throw new Error('delta failure');
          },
        },
      ),
      /delta failure/,
    );
    const interrupts = calls.filter((call) => call.method === 'turn/interrupt');
    assert.deepEqual(interrupts, [
      { method: 'turn/interrupt', params: { threadId: 'thread-delta', turnId: 'turn-delta-1' } },
    ]);
  }

  // 4) Request timeout -> interrupts once with threadId + turnId
  {
    const client = new CodexAppServerClient(
      clientConfig({ requestTimeoutMs: 25 }),
      () => undefined,
    );
    client.resolveModel = async () => model;
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const harness = client as unknown as {
      request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
    };
    harness.request = async (method, params) => {
      calls.push({ method, params });
      if (method === 'thread/start') {
        return { thread: { id: 'thread-timeout' } };
      }
      if (method === 'turn/start') {
        return { turn: { id: 'turn-timeout-1' } };
      }
      return {};
    };

    await assert.rejects(
      client.runText('Hello', { id: model.id, model: model.model }),
      /timed out/,
    );
    const interrupts = calls.filter((call) => call.method === 'turn/interrupt');
    assert.deepEqual(interrupts, [
      {
        method: 'turn/interrupt',
        params: { threadId: 'thread-timeout', turnId: 'turn-timeout-1' },
      },
    ]);
  }

  // 5) Abort during thread/inject_items skips onReady and turn/start cleanly
  {
    const client = new CodexAppServerClient(clientConfig(), () => undefined);
    client.resolveModel = async () => model;
    const calls: string[] = [];
    const abortController = new AbortController();
    const harness = client as unknown as {
      request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
    };
    harness.request = async (method) => {
      calls.push(method);
      if (method === 'thread/start') {
        return { thread: { id: 'thread-inject-abort' } };
      }
      if (method === 'thread/inject_items') {
        abortController.abort();
        return {};
      }
      return {};
    };
    let ready = false;
    await assert.rejects(
      client.runText(
        'Hello',
        { id: model.id, model: model.model },
        {
          signal: abortController.signal,
          historyItems: [
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: 'Earlier' }],
            },
          ],
          onReady: () => {
            ready = true;
          },
        },
      ),
      /cancelled/,
    );
    assert.equal(ready, false);
    assert.deepEqual(calls, ['thread/start', 'thread/inject_items', 'thread/unsubscribe']);
  }
});

test('replies to item/permissions/requestApproval with an object profile and handles closed stdin', () => {
  const logs: string[] = [];
  const client = new CodexAppServerClient(clientConfig(), (message) => logs.push(message));
  const sent: unknown[] = [];
  const harness = client as unknown as {
    send(message: unknown): void;
    handleLine(line: string): void;
  };
  harness.send = (message) => sent.push(message);

  harness.handleLine(
    JSON.stringify({ id: 'req-perm-1', method: 'item/permissions/requestApproval', params: {} }),
  );
  assert.deepEqual(sent, [
    {
      id: 'req-perm-1',
      result: { permissions: {}, scope: 'turn' },
    },
  ]);

  const disconnected = new CodexAppServerClient(clientConfig(), (message) => logs.push(message));
  const disconnectedHarness = disconnected as unknown as {
    handleLine(line: string): void;
  };
  assert.doesNotThrow(() => {
    disconnectedHarness.handleLine(
      JSON.stringify({ id: 9, method: 'item/commandExecution/requestApproval', params: {} }),
    );
  });
  assert.ok(logs.some((entry) => /Failed to reply to server request/i.test(entry)));
});

test('does not let a failed startup clobber a subsequent startup retry', async () => {
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  let attempts = 0;
  let releaseFirstReject!: () => void;
  const firstChild = { killed: false, kill() { this.killed = true; } };
  const secondChild = { killed: false, kill() { this.killed = true; } };

  const harness = client as unknown as {
    child: unknown;
    startPromise: Promise<void> | null;
    ensureStarted(): Promise<void>;
    startInternal(): Promise<void>;
    handleExit(error: Error, child: unknown): void;
  };

  harness.startInternal = async () => {
    attempts += 1;
    if (attempts === 1) {
      harness.child = firstChild;
      await new Promise<void>((resolve) => {
        releaseFirstReject = resolve;
      });
      throw new Error('first startup failed');
    }
    harness.child = secondChild;
  };

  const first = harness.ensureStarted();
  harness.handleExit(new Error('first child exited'), firstChild);
  // Startup is still owned by `first` until its finally block finishes
  assert.notEqual(harness.startPromise, null);
  releaseFirstReject();
  await assert.rejects(first, /first startup failed/);
  assert.equal(harness.startPromise, null);

  await harness.ensureStarted();
  assert.equal(harness.child, secondChild);
  assert.equal(secondChild.killed, false);
});

test('ignores non-object JSON-RPC lines and normalizes invalid notification params', () => {
  const logs: string[] = [];
  const client = new CodexAppServerClient(clientConfig(), (message) => logs.push(message));
  const harness = client as unknown as {
    handleLine(line: string): void;
  };

  assert.doesNotThrow(() => {
    harness.handleLine('null');
    harness.handleLine('123');
    harness.handleLine('"hello"');
    harness.handleLine('[]');
  });
  assert.equal(
    logs.filter((entry) => /Ignored malformed JSON-RPC line/.test(entry)).length,
    4,
  );

  assert.doesNotThrow(() => {
    harness.handleLine(JSON.stringify({ method: 'turn/started', params: 'invalid' }));
    harness.handleLine(JSON.stringify({ method: 'turn/started', params: [] }));
  });
});

test('stop cancels in-flight startup without spawning an orphaned child or overwriting status', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-stop-race-'));
  const client = new CodexAppServerClient(
    clientConfig({ dataDirectory: dir, runtimeDirectory: path.join(dir, 'runtime') }),
    () => undefined,
  );
  try {
    const statusPromise = client.getStatus();
    await client.stop();
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    assert.equal((client as unknown as { child: unknown }).child, null);
    const status = await statusPromise;
    assert.equal(status.ready, false);
  } finally {
    await client.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }

  const refreshClient = new CodexAppServerClient(clientConfig(), () => undefined);
  let resolveAccountRead!: (value: unknown) => void;
  let accountReadStarted!: () => void;
  const accountReadPending = new Promise<void>((resolve) => {
    accountReadStarted = resolve;
  });
  const stubChild = { killed: false, kill() { this.killed = true; } };
  const harness = refreshClient as unknown as {
    child: unknown;
    status: { ready: boolean; authMode: string | null; planType: string | null; error?: string };
    request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  };
  harness.child = stubChild;
  harness.status = { ready: false, authMode: null, planType: null, error: 'Not authenticated' };
  harness.request = (method) => {
    if (method === 'account/read') {
      accountReadStarted();
      return new Promise((resolve) => {
        resolveAccountRead = resolve;
      });
    }
    return Promise.resolve({});
  };

  const pendingStatus = refreshClient.getStatus();
  await accountReadPending;
  await refreshClient.stop();
  resolveAccountRead({ account: { type: 'chatgpt', planType: 'plus' }, requiresOpenaiAuth: true });
  const stoppedStatus = await pendingStatus;
  assert.equal(stoppedStatus.ready, false);
  assert.equal(harness.status.ready, false);
});

test('handles malformed turn/completed items safely and streams snake_case agent_message deltas', async () => {
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  const harness = client as unknown as {
    handleLine(line: string): void;
    waitForTurn(threadId: string, options: { onDelta?: (delta: string) => void }): Promise<{
      content: string;
      usage: unknown;
    }>;
  };

  try {
    const malformedResult = harness.waitForTurn('thread-malformed-items', {});
    void malformedResult.catch(() => undefined);
    harness.handleLine(
      JSON.stringify({
        method: 'item/completed',
        params: {
          threadId: 'thread-malformed-items',
          item: { type: 'agentMessage', phase: 'final_answer', text: 'from-item-completed' },
        },
      }),
    );
    assert.doesNotThrow(() => {
      harness.handleLine(
        JSON.stringify({
          method: 'turn/completed',
          params: {
            threadId: 'thread-malformed-items',
            turn: { status: 'completed', items: 'not-an-array' },
          },
        }),
      );
    });
    assert.equal((await malformedResult).content, 'from-item-completed');

    const nullItemResult = harness.waitForTurn('thread-null-item', {});
    void nullItemResult.catch(() => undefined);
    assert.doesNotThrow(() => {
      harness.handleLine(
        JSON.stringify({
          method: 'turn/completed',
          params: {
            threadId: 'thread-null-item',
            turn: {
              status: 'completed',
              items: [null, 42, { type: 'agentMessage', phase: 'final_answer', text: 'survived' }],
            },
          },
        }),
      );
    });
    assert.equal((await nullItemResult).content, 'survived');

    const deltas: string[] = [];
    const snakeResult = harness.waitForTurn('thread-snake', {
      onDelta: (delta) => deltas.push(delta),
    });
    void snakeResult.catch(() => undefined);
    harness.handleLine(
      JSON.stringify({
        method: 'item/started',
        params: {
          threadId: 'thread-snake',
          item: { type: 'agent_message', id: 'msg-snake', phase: 'final_answer' },
        },
      }),
    );
    harness.handleLine(
      JSON.stringify({
        method: 'item/agentMessage/delta',
        params: { threadId: 'thread-snake', itemId: 'msg-snake', delta: 'hello' },
      }),
    );
    harness.handleLine(
      JSON.stringify({
        method: 'turn/completed',
        params: {
          threadId: 'thread-snake',
          turn: {
            status: 'completed',
            items: [{ type: 'agent_message', phase: 'final_answer', text: 'hello' }],
          },
        },
      }),
    );
    assert.deepEqual(deltas, ['hello']);
    assert.equal((await snakeResult).content, 'hello');
  } finally {
    await client.stop();
  }
});

test('refreshes unauthenticated status on subsequent getStatus and listModels calls', async () => {
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  const harness = client as unknown as {
    child: unknown;
    status: { ready: boolean; authMode: string | null; planType: string | null; error?: string };
    request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  };
  const stubChild = { killed: false, kill() { this.killed = true; } };
  harness.child = stubChild;
  harness.status = {
    ready: false,
    authMode: null,
    planType: null,
    error: 'Run npm run codex:login before using Codex Bridge',
  };
  harness.request = async (method) => {
    if (method === 'account/read') {
      return { account: { type: 'chatgpt', planType: 'plus' }, requiresOpenaiAuth: true };
    }
    if (method === 'model/list') {
      return { data: [RAW_MODELS[0]] };
    }
    return {};
  };

  assert.deepEqual(await client.getStatus(), {
    ready: true,
    authMode: 'chatgpt',
    planType: 'plus',
    error: undefined,
  });

  harness.status = {
    ready: false,
    authMode: null,
    planType: null,
    error: 'Run npm run codex:login before using Codex Bridge',
  };
  const models = await client.listModels();
  assert.deepEqual(models.map((entry) => entry.id), ['gpt-5.6-sol']);
});

test('passes multimodal inputItems, input_image history, outputSchema, and 0.179.0 thread hardening', async () => {
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  const selected = normalizeGpt56Models(RAW_MODELS)[0];
  assert.ok(selected);
  const model = selected as CodexModel;
  client.resolveModel = async () => model;

  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const harness = client as unknown as {
    request(
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number,
    ): Promise<unknown>;
    waitForTurn(): Promise<{ content: string; usage: null }>;
  };
  harness.request = async (method, params) => {
    calls.push({ method, params });
    return method === 'thread/start'
      ? { thread: { id: 'thread-multimodal' }, instructionSources: [] }
      : { turn: { id: 'turn-multimodal' } };
  };
  harness.waitForTurn = async () => ({ content: '{"ok":true}', usage: null });

  const inputItems: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; url: string; detail?: 'auto' | 'low' | 'high' | 'original' }
  > = [
    { type: 'text', text: 'Inspect this screenshot' },
    { type: 'image', url: 'data:image/png;base64,AAAA', detail: 'high' },
    { type: 'image', url: 'data:image/png;base64,BBBB' },
  ];
  const historyItems = [
    {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'Previous image' },
        { type: 'input_image', image_url: 'data:image/png;base64,CCCC', detail: 'low' },
      ],
    },
  ];
  const outputSchema = {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
    additionalProperties: false,
  };

  const result = await client.runText(
    'fallback prompt',
    { id: model.id, model: model.model },
    {
      historyItems,
      inputItems,
      outputSchema,
    },
  );
  inputItems[0] = { type: 'text', text: 'mutated' };

  assert.deepEqual(result, { content: '{"ok":true}', usage: null });

  const threadStart = calls.find((call) => call.method === 'thread/start');
  assert.ok(threadStart);
  assert.equal('environments' in threadStart.params, false);
  const config = threadStart.params.config as {
    project_doc_max_bytes?: unknown;
    features?: Record<string, unknown>;
  };
  assert.equal(config.project_doc_max_bytes, 0);
  const features = config.features ?? {};
  for (const flag of [
    'view_image',
    'sleep_tool',
    'unified_exec_tty',
    'multi_agent_v2',
    'browser_use_external',
    'browser_use_full_cdp_access',
    'browser_annotation_api',
    'code_mode_host',
    'remote_plugin',
    'plugin_sharing',
    'shell_snapshot',
    'skill_mcp_dependency_install',
    'tool_call_mcp_elicitation',
    'auth_elicitation',
    'in_app_local_automation',
    'model_catalog_lookup',
    'network_proxy',
    'external_agent_memory_import',
    'daemon_auto_start',
    'daemon_updates',
    'pets',
    'pets_creation',
    'guardian_approval',
    'command_sessions_world_state',
    'recommended_plugins',
  ]) {
    assert.equal(features[flag], false, flag + ' must be disabled');
  }
  assert.ok(Object.values(features).every((value) => value === false));

  const inject = calls.find((call) => call.method === 'thread/inject_items');
  assert.deepEqual(inject?.params.items, historyItems);

  const turnStart = calls.find((call) => call.method === 'turn/start');
  assert.deepEqual(turnStart?.params.input, [
    { type: 'text', text: 'Inspect this screenshot' },
    { type: 'image', url: 'data:image/png;base64,AAAA', detail: 'high' },
    { type: 'image', url: 'data:image/png;base64,BBBB' },
  ]);
  assert.deepEqual(turnStart?.params.outputSchema, outputSchema);
});

test('rejects non-empty instructionSources with CodexProtocolError and unsubscribes the thread', async () => {
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  const selected = normalizeGpt56Models(RAW_MODELS)[0];
  assert.ok(selected);
  const model = selected as CodexModel;
  client.resolveModel = async () => model;

  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const harness = client as unknown as {
    request(
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number,
    ): Promise<unknown>;
  };
  harness.request = async (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/start') {
      return {
        thread: { id: 'thread-leaked-instructions' },
        instructionSources: ['AGENTS.md'],
      };
    }
    return {};
  };

  await assert.rejects(
    client.runText('Hello', { id: model.id, model: model.model }),
    (error: unknown) => error instanceof CodexProtocolError,
  );
  assert.deepEqual(calls, [
    calls[0],
    { method: 'thread/unsubscribe', params: { threadId: 'thread-leaked-instructions' } },
  ]);
});

test('declines legacy applyPatchApproval and execCommandApproval requests with denied', () => {
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  const sent: Array<Record<string, unknown>> = [];
  const internals = client as unknown as {
    send(message: Record<string, unknown>): void;
    handleServerRequest(message: { id: number; method: string }): void;
  };
  internals.send = (message) => {
    sent.push(message);
  };

  internals.handleServerRequest({ id: 10, method: 'applyPatchApproval' });
  internals.handleServerRequest({ id: 11, method: 'execCommandApproval' });

  assert.deepEqual(sent, [
    { id: 10, result: { decision: 'denied' } },
    { id: 11, result: { decision: 'denied' } },
  ]);
});

test('unsubscribes late thread/start on abort and flushes turn/interrupt before thread/unsubscribe', async () => {
  const selected = normalizeGpt56Models(RAW_MODELS)[0];
  assert.ok(selected);
  const model = selected as CodexModel;

  // 1) Late thread/start abort -> unsubscribes when thread/start eventually resolves
  {
    const client = new CodexAppServerClient(clientConfig(), () => undefined);
    client.resolveModel = async () => model;
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let resolveThreadStart!: (value: unknown) => void;
    const threadStartPending = new Promise((resolve) => {
      resolveThreadStart = resolve;
    });
    const abortController = new AbortController();
    const harness = client as unknown as {
      request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
    };
    harness.request = async (method, params) => {
      calls.push({ method, params });
      if (method === 'thread/start') {
        queueMicrotask(() => abortController.abort());
        return threadStartPending;
      }
      return {};
    };

    await assert.rejects(
      client.runText(
        'Hello',
        { id: model.id, model: model.model },
        { signal: abortController.signal },
      ),
      (error: unknown) => error instanceof CodexCancelledError,
    );
    assert.equal(calls.filter((call) => call.method === 'thread/unsubscribe').length, 0);

    resolveThreadStart({ thread: { id: 'thread-late-abort' } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(
      calls.filter((call) => call.method === 'thread/unsubscribe'),
      [{ method: 'thread/unsubscribe', params: { threadId: 'thread-late-abort' } }],
    );
  }

  // 2) turn/interrupt completes strictly before thread/unsubscribe is sent
  {
    const client = new CodexAppServerClient(clientConfig(), () => undefined);
    client.resolveModel = async () => model;
    const events: string[] = [];
    let resolveInterrupt!: () => void;
    const interruptPending = new Promise<void>((resolve) => {
      resolveInterrupt = resolve;
    });
    const abortController = new AbortController();
    const harness = client as unknown as {
      request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
    };
    harness.request = async (method) => {
      events.push('start:' + method);
      if (method === 'thread/start') {
        return { thread: { id: 'thread-order' } };
      }
      if (method === 'turn/start') {
        queueMicrotask(() => abortController.abort());
        return { turn: { id: 'turn-order-1' } };
      }
      if (method === 'turn/interrupt') {
        await interruptPending;
        events.push('end:turn/interrupt');
        return {};
      }
      return {};
    };

    const runPromise = client.runText(
      'Hello',
      { id: model.id, model: model.model },
      { signal: abortController.signal },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(events.includes('start:turn/interrupt'), true);
    assert.equal(events.includes('start:thread/unsubscribe'), false);

    resolveInterrupt();
    await assert.rejects(runPromise, (error: unknown) => error instanceof CodexCancelledError);
    assert.ok(events.indexOf('end:turn/interrupt') < events.indexOf('start:thread/unsubscribe'));
  }
});

test('captures moderation flags on final answers, suppresses partial_answer, and prefers tokenUsage.total', async () => {
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  const harness = client as unknown as {
    handleNotification(method: string, params: Record<string, unknown>): void;
    waitForTurn(
      threadId: string,
      options: { onDelta?: (delta: string) => void },
    ): Promise<{ content: string; usage: unknown; moderated?: boolean }>;
  };

  // 1) partial_answer suppressed, moderation from item/completed, tokenUsage.total preferred over last
  {
    const deltas: string[] = [];
    const pending = harness.waitForTurn('thread-mod-1', {
      onDelta: (delta) => deltas.push(delta),
    });

    harness.handleNotification('item/started', {
      threadId: 'thread-mod-1',
      item: { type: 'agentMessage', id: 'partial-1', phase: 'partial_answer' },
    });
    harness.handleNotification('item/agentMessage/delta', {
      threadId: 'thread-mod-1',
      itemId: 'partial-1',
      delta: 'hidden partial',
    });
    harness.handleNotification('item/completed', {
      threadId: 'thread-mod-1',
      item: {
        type: 'agentMessage',
        id: 'partial-1',
        phase: 'partial_answer',
        text: 'hidden partial',
      },
    });

    harness.handleNotification('item/started', {
      threadId: 'thread-mod-1',
      item: { type: 'agentMessage', id: 'final-1', phase: 'final_answer' },
    });
    harness.handleNotification('item/agentMessage/delta', {
      threadId: 'thread-mod-1',
      itemId: 'final-1',
      delta: 'safe answer',
    });
    harness.handleNotification('item/completed', {
      threadId: 'thread-mod-1',
      item: {
        type: 'agentMessage',
        id: 'final-1',
        phase: 'final_answer',
        text: 'safe answer',
        moderation: { moderated: true },
      },
    });
    harness.handleNotification('thread/tokenUsage/updated', {
      threadId: 'thread-mod-1',
      tokenUsage: {
        total: {
          totalTokens: 50,
          inputTokens: 30,
          cachedInputTokens: 5,
          outputTokens: 20,
          reasoningOutputTokens: 4,
        },
        last: {
          totalTokens: 12,
          inputTokens: 8,
          cachedInputTokens: 1,
          outputTokens: 4,
          reasoningOutputTokens: 0,
        },
      },
    });
    harness.handleNotification('turn/completed', {
      threadId: 'thread-mod-1',
      turn: {
        status: 'completed',
        items: [{ type: 'agentMessage', phase: 'final_answer', text: 'safe answer' }],
      },
    });

    assert.deepEqual(deltas, ['safe answer']);
    assert.deepEqual(await pending, {
      content: 'safe answer',
      moderated: true,
      usage: {
        totalTokens: 50,
        inputTokens: 30,
        cachedInputTokens: 5,
        outputTokens: 20,
        reasoningOutputTokens: 4,
      },
    });
  }

  // 2) moderation from turn.items[] and tokenUsage.last fallback when total is invalid
  {
    const pending = harness.waitForTurn('thread-mod-2', {});
    harness.handleNotification('thread/tokenUsage/updated', {
      threadId: 'thread-mod-2',
      tokenUsage: {
        total: { totalTokens: -1 },
        last: {
          totalTokens: 10,
          inputTokens: 6,
          cachedInputTokens: 0,
          outputTokens: 4,
          reasoningOutputTokens: 0,
        },
      },
    });
    harness.handleNotification('turn/completed', {
      threadId: 'thread-mod-2',
      turn: {
        status: 'completed',
        items: [
          {
            type: 'agent_message',
            phase: 'final_answer',
            text: 'moderated from turn',
            moderation: { moderated: true },
          },
        ],
      },
    });

    assert.deepEqual(await pending, {
      content: 'moderated from turn',
      moderated: true,
      usage: {
        totalTokens: 10,
        inputTokens: 6,
        cachedInputTokens: 0,
        outputTokens: 4,
        reasoningOutputTokens: 0,
      },
    });
  }
});

test('maps TurnError codexErrorInfo variants and lifecycle errors to typed classes', async () => {
  const client = new CodexAppServerClient(clientConfig({ requestTimeoutMs: 25 }), () => undefined);
  const harness = client as unknown as {
    child: unknown;
    status: { ready: boolean; authMode: string | null; planType: string | null; error?: string };
    send(message: unknown): void;
    requestRaw<T>(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<T>;
    handleNotification(method: string, params: Record<string, unknown>): void;
    waitForTurn(threadId: string, options: Record<string, unknown>): Promise<unknown>;
  };

  const cases: Array<{
    via: 'turn/completed' | 'error';
    error: Record<string, unknown>;
    check: (error: unknown) => boolean;
  }> = [
    {
      via: 'turn/completed',
      error: { message: 'Context full', codexErrorInfo: 'contextWindowExceeded' },
      check: (e) => e instanceof CodexContextLengthError && /Context full/.test(e.message),
    },
    {
      via: 'turn/completed',
      error: { message: 'Too many requests', codexErrorInfo: 'rateLimitExceeded' },
      check: (e) => e instanceof CodexRateLimitError,
    },
    {
      via: 'error',
      error: { message: 'Usage exhausted', codexErrorInfo: 'usageLimitExceeded' },
      check: (e) => e instanceof CodexRateLimitError,
    },
    {
      via: 'error',
      error: { message: 'Budget hit', codexErrorInfo: 'sessionBudgetExceeded' },
      check: (e) => e instanceof CodexRateLimitError,
    },
    {
      via: 'turn/completed',
      error: { message: 'Org spend cap', codexErrorInfo: { workspaceSpendLimitExceeded: {} } },
      check: (e) => e instanceof CodexRateLimitError,
    },
    {
      via: 'error',
      error: { message: 'Gateway spend cap', codexErrorInfo: 'gatewaySpendLimitExceeded' },
      check: (e) => e instanceof CodexRateLimitError,
    },
    {
      via: 'turn/completed',
      error: { message: 'Bearer secret-token expired', codexErrorInfo: 'unauthorized' },
      check: (e) =>
        e instanceof CodexAuthenticationError &&
        !e.message.includes('secret-token') &&
        e.message.includes('[REDACTED]'),
    },
    {
      via: 'turn/completed',
      error: { message: 'Model missing', codexErrorInfo: 'modelNotFound' },
      check: (e) => e instanceof ModelUnavailableError && /Model missing/.test(e.message),
    },
    {
      via: 'error',
      error: { codexErrorInfo: 'modelNotFound' },
      check: (e) =>
        e instanceof ModelUnavailableError &&
        e.message === 'The requested Codex model is unavailable',
    },
    {
      via: 'turn/completed',
      error: { message: 'Cyber blocked', codexErrorInfo: 'cyberPolicy' },
      check: (e) => e instanceof CodexPolicyError,
    },
    {
      via: 'error',
      error: { message: 'Bio blocked', codexErrorInfo: 'bioPolicy' },
      check: (e) => e instanceof CodexPolicyError,
    },
    {
      via: 'turn/completed',
      error: { message: 'Policy violation', codexErrorInfo: 'misalignmentPolicyViolation' },
      check: (e) => e instanceof CodexPolicyError,
    },
    {
      via: 'error',
      error: { message: 'Hook denied', codexErrorInfo: 'inferenceHookDenied' },
      check: (e) => e instanceof CodexPolicyError,
    },
    {
      via: 'error',
      error: { message: 'Too many denials', codexErrorInfo: 'tooManyDenials' },
      check: (e) => e instanceof CodexPolicyError,
    },
    {
      via: 'turn/completed',
      error: {
        message: 'Policy capacity unavailable',
        codexErrorInfo: 'policyCapacityUnavailable',
      },
      check: (e) => e instanceof CodexUpstreamError && e.httpStatusCode === 503,
    },
    {
      via: 'turn/completed',
      error: {
        message: 'Bad gateway',
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } },
      },
      check: (e) => e instanceof CodexUpstreamError && e.httpStatusCode === 502,
    },
    {
      via: 'error',
      error: {
        message: 'Stream dropped',
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
      },
      check: (e) => e instanceof CodexUpstreamError && e.httpStatusCode === 503,
    },
    {
      via: 'turn/completed',
      error: { message: 'Overloaded', codexErrorInfo: 'serverOverloaded' },
      check: (e) => e instanceof CodexUpstreamError && e.httpStatusCode === undefined,
    },
    {
      via: 'error',
      error: { message: 'Flex unavailable', codexErrorInfo: 'flexUnavailable' },
      check: (e) => e instanceof CodexUpstreamError,
    },
    {
      via: 'turn/completed',
      error: { message: 'Internal error', codexErrorInfo: 'internalServerError' },
      check: (e) => e instanceof CodexUpstreamError,
    },
  ];

  for (const [index, entry] of cases.entries()) {
    const threadId = 'thread-err-' + index;
    const pending = harness.waitForTurn(threadId, {});
    if (entry.via === 'error') {
      harness.handleNotification('error', {
        threadId,
        willRetry: false,
        error: entry.error,
      });
    } else {
      harness.handleNotification('turn/completed', {
        threadId,
        turn: { status: 'failed', error: entry.error },
      });
    }
    await assert.rejects(pending, entry.check);
  }

  // Turn timeout throws CodexTurnTimeoutError
  await assert.rejects(
    harness.waitForTurn('thread-turn-timeout', {}),
    (error: unknown) => error instanceof CodexTurnTimeoutError && /timed out/.test(error.message),
  );

  // RPC timeout throws CodexRequestTimeoutError
  harness.send = () => undefined;
  await assert.rejects(
    harness.requestRaw('model/list', {}, 15),
    (error: unknown) =>
      error instanceof CodexRequestTimeoutError && /timed out/.test(error.message),
  );

  // Unauthenticated listModels throws CodexAuthenticationError
  const authClient = new CodexAppServerClient(clientConfig(), () => undefined);
  const authHarness = authClient as unknown as {
    child: unknown;
    status: { ready: boolean; authMode: string | null; planType: string | null; error?: string };
    request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  };
  const stubAuthChild = { killed: false, kill() { this.killed = true; } };
  authHarness.child = stubAuthChild;
  authHarness.status = { ready: false, authMode: null, planType: null };
  authHarness.request = async () => ({ account: null, requiresOpenaiAuth: true });
  await assert.rejects(
    authClient.listModels(),
    (error: unknown) => error instanceof CodexAuthenticationError,
  );
});

test('assertReasoningEffortSupported validates any advertised effort string strictly', () => {
  const model: CodexModel = {
    id: 'gpt-5.6-custom',
    model: 'gpt-5.6-custom',
    displayName: 'GPT-5.6 Custom',
    isDefault: true,
    supportedReasoningEfforts: [
      { reasoningEffort: 'low' },
      { reasoningEffort: 'max' },
      { reasoningEffort: 'ultra' },
    ],
  };

  assert.doesNotThrow(() => assertReasoningEffortSupported(model, 'max'));
  assert.doesNotThrow(() => assertReasoningEffortSupported(model, 'ULTRA'));
  assert.throws(() => assertReasoningEffortSupported(model, 'medium'), ModelUnavailableError);
  assert.throws(() => assertReasoningEffortSupported(model, '   '), ModelUnavailableError);
});

test('joins multiple final_answer items in one turn from turn.items and item/completed fallback', async () => {
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  const harness = client as unknown as {
    handleNotification(method: string, params: Record<string, unknown>): void;
    waitForTurn(
      threadId: string,
      options: { onDelta?: (delta: string) => void },
    ): Promise<{ content: string; usage: unknown; moderated?: boolean }>;
  };

  // 1) Multiple final_answer items in turn.items joined in order matching deltas
  {
    const deltas: string[] = [];
    const pending = harness.waitForTurn('thread-multi-final-1', {
      onDelta: (delta) => deltas.push(delta),
    });

    harness.handleNotification('item/started', {
      threadId: 'thread-multi-final-1',
      item: { type: 'agentMessage', id: 'final-1', phase: 'final_answer' },
    });
    harness.handleNotification('item/agentMessage/delta', {
      threadId: 'thread-multi-final-1',
      itemId: 'final-1',
      delta: 'Part 1 ',
    });
    harness.handleNotification('item/completed', {
      threadId: 'thread-multi-final-1',
      item: { type: 'agentMessage', id: 'final-1', phase: 'final_answer', text: 'Part 1 ' },
    });
    harness.handleNotification('item/started', {
      threadId: 'thread-multi-final-1',
      item: { type: 'agentMessage', id: 'commentary-1', phase: 'commentary' },
    });
    harness.handleNotification('item/agentMessage/delta', {
      threadId: 'thread-multi-final-1',
      itemId: 'commentary-1',
      delta: 'ignored',
    });
    harness.handleNotification('item/started', {
      threadId: 'thread-multi-final-1',
      item: { type: 'agentMessage', id: 'final-2', phase: 'final_answer' },
    });
    harness.handleNotification('item/agentMessage/delta', {
      threadId: 'thread-multi-final-1',
      itemId: 'final-2',
      delta: 'Part 2',
    });
    harness.handleNotification('item/completed', {
      threadId: 'thread-multi-final-1',
      item: { type: 'agentMessage', id: 'final-2', phase: 'final_answer', text: 'Part 2' },
    });
    harness.handleNotification('turn/completed', {
      threadId: 'thread-multi-final-1',
      turn: {
        status: 'completed',
        items: [
          { type: 'agentMessage', id: 'final-1', phase: 'final_answer', text: 'Part 1 ' },
          { type: 'agentMessage', id: 'commentary-1', phase: 'commentary', text: 'ignored' },
          { type: 'agentMessage', id: 'final-2', phase: 'final_answer', text: 'Part 2' },
        ],
      },
    });

    assert.deepEqual(deltas, ['Part 1 ', 'Part 2']);
    assert.deepEqual(await pending, { content: 'Part 1 Part 2', usage: null });
  }

  // 2) Fallback to joined waiter.messages when turn.items has no final_answer entries
  {
    const pending = harness.waitForTurn('thread-multi-final-2', {});
    harness.handleNotification('item/completed', {
      threadId: 'thread-multi-final-2',
      item: { type: 'agentMessage', id: 'f1', phase: 'final_answer', text: 'Alpha-' },
    });
    harness.handleNotification('item/completed', {
      threadId: 'thread-multi-final-2',
      item: { type: 'agentMessage', id: 'f2', phase: 'final_answer', text: 'Beta' },
    });
    harness.handleNotification('turn/completed', {
      threadId: 'thread-multi-final-2',
      turn: { status: 'completed', items: [] },
    });

    assert.deepEqual(await pending, { content: 'Alpha-Beta', usage: null });
  }
});

test('does not repopulate stale modelCatalog when listModels resolves after stop or exit', async () => {
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  let resolveModelList!: (value: unknown) => void;
  let modelListStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    modelListStarted = resolve;
  });
  const stubChild = { killed: false, kill() { this.killed = true; } };
  const harness = client as unknown as {
    child: unknown;
    status: { ready: boolean; authMode: string | null; planType: string | null };
    modelCatalog: unknown;
    modelCatalogPromise: unknown;
    request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  };
  harness.child = stubChild;
  harness.status = { ready: true, authMode: 'chatgpt', planType: 'plus' };
  harness.request = (method) => {
    if (method === 'model/list') {
      modelListStarted();
      return new Promise((resolve) => {
        resolveModelList = resolve;
      });
    }
    return Promise.resolve({});
  };

  const pending = client.listModels();
  await started;
  await client.stop();
  resolveModelList({ data: [RAW_MODELS[0]] });

  const models = await pending;
  assert.deepEqual(models.map((entry) => entry.id), ['gpt-5.6-sol']);
  assert.equal(harness.modelCatalog, null);
  assert.equal(harness.modelCatalogPromise, null);
});

test('does not send redundant turn/interrupt on fatal error notification', async () => {
  const selected = normalizeGpt56Models(RAW_MODELS)[0];
  assert.ok(selected);
  const model = selected as CodexModel;

  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  client.resolveModel = async () => model;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const harness = client as unknown as {
    request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
    handleNotification(method: string, params: Record<string, unknown>): void;
  };
  harness.request = async (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/start') {
      return { thread: { id: 'thread-fatal-err' } };
    }
    if (method === 'turn/start') {
      queueMicrotask(() => {
        harness.handleNotification('error', {
          threadId: 'thread-fatal-err',
          turnId: 'turn-fatal-1',
          willRetry: false,
          error: { message: 'Overloaded', codexErrorInfo: 'serverOverloaded' },
        });
      });
      return { turn: { id: 'turn-fatal-1' } };
    }
    return {};
  };

  await assert.rejects(
    client.runText('Hello', { id: model.id, model: model.model }),
    (error: unknown) => error instanceof CodexUpstreamError,
  );
  assert.equal(
    calls.filter((call) => call.method === 'turn/interrupt').length,
    0,
  );
  assert.ok(calls.some((call) => call.method === 'thread/unsubscribe'));
});

test('rejects completed turn missing final_answer with CodexProtocolError', async () => {
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  const harness = client as unknown as {
    handleNotification(method: string, params: Record<string, unknown>): void;
    waitForTurn(threadId: string, options: Record<string, unknown>): Promise<unknown>;
  };

  const pending = harness.waitForTurn('thread-missing-final', {});
  harness.handleNotification('turn/completed', {
    threadId: 'thread-missing-final',
    turn: {
      status: 'completed',
      items: [{ type: 'agentMessage', phase: 'commentary', text: 'internal only' }],
    },
  });

  await assert.rejects(
    pending,
    (error: unknown) =>
      error instanceof CodexProtocolError &&
      error.scope === 'generation' &&
      error.message === 'Codex returned no final response',
  );
});

test('stop ends stdin and terminates a real wrapper child and grandchild process tree', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-tree-kill-'));
  const grandchildPidFile = path.join(dir, 'grandchild.pid');
  const stdinEndedFile = path.join(dir, 'stdin-ended.txt');
  const wrapperScript = path.join(dir, 'wrapper.mjs');
  const grandchildScript = path.join(dir, 'grandchild.mjs');

  await writeFile(grandchildScript, 'setInterval(() => {}, 10_000);\n', 'utf8');
  await writeFile(
    wrapperScript,
    [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      `const child = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: 'ignore', windowsHide: true });`,
      `writeFileSync(${JSON.stringify(grandchildPidFile)}, String(child.pid), 'utf8');`,
      'process.stdin.resume();',
      `process.stdin.once('end', () => { writeFileSync(${JSON.stringify(stdinEndedFile)}, 'ended', 'utf8'); });`,
      'setInterval(() => {}, 10_000);',
    ].join('\n'),
    'utf8',
  );

  const child = spawn(process.execPath, [wrapperScript], {
    cwd: dir,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const client = new CodexAppServerClient(
    clientConfig({ dataDirectory: dir, runtimeDirectory: dir }),
    () => undefined,
  );
  (client as unknown as { child: unknown }).child = child;

  let grandchildPid = 0;
  try {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      try {
        const raw = (await readFile(grandchildPidFile, 'utf8')).trim();
        const parsed = Number(raw);
        if (Number.isInteger(parsed) && parsed > 0) {
          grandchildPid = parsed;
          break;
        }
      } catch {
        // Wait for wrapper to spawn grandchild and write PID file.
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(grandchildPid > 0, 'expected wrapper to write grandchild PID');
    assert.ok(child.pid && child.pid > 0);
    assert.equal(isProcessAlive(child.pid), true);
    assert.equal(isProcessAlive(grandchildPid), true);

    await client.stop();

    assert.equal(await readFile(stdinEndedFile, 'utf8'), 'ended');
    assert.equal(isProcessAlive(child.pid), false, 'wrapper child should be terminated');
    let grandchildAlive = isProcessAlive(grandchildPid);
    for (let attempt = 0; grandchildAlive && attempt < 20; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      grandchildAlive = isProcessAlive(grandchildPid);
    }
    assert.equal(grandchildAlive, false, 'grandchild process should be terminated');
  } finally {
    if (grandchildPid > 0 && isProcessAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
    if (child.pid && isProcessAlive(child.pid)) {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('invalidates auth state and modelCatalog on unauthorized errors and maps interrupted turn to CodexCancelledError', async () => {
  for (const via of ['error', 'turn/completed'] as const) {
    const client = new CodexAppServerClient(clientConfig(), () => undefined);
    let accountReads = 0;
    const stubChild = { killed: false, kill() { this.killed = true; } };
    const harness = client as unknown as {
      child: unknown;
      status: { ready: boolean; authMode: string | null; planType: string | null; error?: string };
      modelCatalog: { models: CodexModel[]; expiresAt: number } | null;
      handleNotification(method: string, params: Record<string, unknown>): void;
      waitForTurn(threadId: string, options: Record<string, unknown>): Promise<unknown>;
      request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
    };
    harness.child = stubChild;
    harness.status = { ready: true, authMode: 'chatgpt', planType: 'plus' };
    harness.modelCatalog = {
      models: normalizeGpt56Models(RAW_MODELS),
      expiresAt: Date.now() + 60_000,
    };
    harness.request = async (method) => {
      if (method === 'account/read') {
        accountReads += 1;
        return { account: null, requiresOpenaiAuth: true };
      }
      return {};
    };

    const threadId = 'thread-unauth-' + via;
    const pending = harness.waitForTurn(threadId, {});
    if (via === 'error') {
      harness.handleNotification('error', {
        threadId,
        willRetry: false,
        error: { message: 'Token expired', codexErrorInfo: 'unauthorized' },
      });
    } else {
      harness.handleNotification('turn/completed', {
        threadId,
        turn: {
          status: 'failed',
          error: { message: 'Token expired', codexErrorInfo: 'unauthorized' },
        },
      });
    }

    await assert.rejects(pending, (error: unknown) => error instanceof CodexAuthenticationError);
    assert.equal(harness.status.ready, false);
    assert.equal(harness.modelCatalog, null);

    const refreshed = await client.getStatus();
    assert.equal(accountReads, 1);
    assert.equal(refreshed.ready, false);
  }

  const interruptedClient = new CodexAppServerClient(clientConfig(), () => undefined);
  const interruptedHarness = interruptedClient as unknown as {
    handleNotification(method: string, params: Record<string, unknown>): void;
    waitForTurn(threadId: string, options: Record<string, unknown>): Promise<unknown>;
  };
  const interrupted = interruptedHarness.waitForTurn('thread-interrupted', {});
  interruptedHarness.handleNotification('turn/completed', {
    threadId: 'thread-interrupted',
    turn: { status: 'interrupted' },
  });
  await assert.rejects(
    interrupted,
    (error: unknown) =>
      error instanceof CodexCancelledError && error.message === 'Codex turn interrupted',
  );
});

test('refreshAccountStatus fails closed on missing or invalid account/read responses', async () => {
  const cases: Array<{
    payload: unknown;
    expectErrorPattern?: RegExp;
  }> = [
    { payload: { requiresOpenaiAuth: true } },
    { payload: { account: null, requiresOpenaiAuth: true } },
    { payload: null, expectErrorPattern: /invalid account status/i },
  ];

  for (const entry of cases) {
    const client = new CodexAppServerClient(clientConfig(), () => undefined);
    const stubChild = { killed: false, kill() { this.killed = true; } };
    const harness = client as unknown as {
      child: unknown;
      status: { ready: boolean; authMode: string | null; planType: string | null; error?: string };
      request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
    };
    harness.child = stubChild;
    harness.status = { ready: false, authMode: null, planType: null };
    harness.request = async (method) => {
      if (method === 'account/read') {
        return entry.payload;
      }
      return {};
    };

    const status = await client.getStatus();
    assert.equal(status.ready, false);
    assert.equal(status.authMode, null);
    assert.equal(status.planType, null);
    if (entry.expectErrorPattern) {
      assert.match(status.error ?? '', entry.expectErrorPattern);
    }
  }
});

test('attachRedactedStderrLogger preserves split UTF-8 and redacts secrets split across chunks', async () => {
  const logs: string[] = [];
  const stderr = new PassThrough();
  const ended = new Promise<void>((resolve) => stderr.once('end', resolve));
  attachRedactedStderrLogger(stderr, (message) => logs.push(message));

  const korean = Buffer.from('한글', 'utf8');
  stderr.write(korean.subarray(0, 2));
  stderr.write(korean.subarray(2));
  stderr.write(Buffer.from(' Authori', 'utf8'));
  stderr.write(Buffer.from('zation: Bearer secr', 'utf8'));
  stderr.write(Buffer.from('et123\n', 'utf8'));

  stderr.write(Buffer.from('key=sk-123456', 'utf8'));
  stderr.write(Buffer.from('7890abcdef1234567890', 'utf8'));
  stderr.end();
  await ended;

  assert.equal(logs.length, 2);
  for (const line of logs) {
    assert.equal(line.includes('\uFFFD'), false, 'must not contain UTF-8 replacement characters');
  }
  assert.match(logs[0] ?? '', /^\[codex\] 한글 /);
  assert.doesNotMatch(logs[0] ?? '', /secret123/);
  assert.match(logs[0] ?? '', /\[REDACTED\]/);
  assert.doesNotMatch(logs[1] ?? '', /sk-1234567890abcdef1234567890/);
  assert.match(logs[1] ?? '', /\[REDACTED\]/);
});

test('attachRedactedStderrLogger never leaks secrets straddling the 8192-char overlong line boundary', async () => {
  const logs: string[] = [];
  const stderr = new PassThrough();
  const ended = new Promise<void>((resolve) => stderr.once('end', resolve));
  attachRedactedStderrLogger(stderr, (message) => logs.push(message));

  // Case 1: Authorization header starts before 8192 and secret tail crosses 8192.
  const authSecret = 'supersecret_boundary_token_999';
  const authPad = 'a '.repeat(4085); // 8170 chars
  stderr.write(authPad + 'Authorization: Bearer ' + authSecret + ' trailing_tail\n');
  stderr.write('recovered after auth line\n');

  // Case 2: API key straddles the 8192-char boundary across chunks without an early newline.
  const apiKey = 'sk-boundary1234567890abcdef';
  const keyPad = 'b '.repeat(4092); // 8184 chars -> "sk-bound" is before 8192, rest after
  stderr.write(keyPad + apiKey.slice(0, 8));
  stderr.write(apiKey.slice(8) + ' more_tail_bytes');
  stderr.write('\nrecovered after key line\n');

  // Case 3: Single whitespace-free overlong line containing a JWT crossing 8192, ending at EOF.
  const jwt =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' +
    'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.' +
    'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  stderr.write('x'.repeat(8150) + jwt + 'y'.repeat(200));
  stderr.end();
  await ended;

  const combined = logs.join('\n');
  assert.doesNotMatch(combined, /supersecret_boundary_token_999/);
  assert.doesNotMatch(combined, /trailing_tail/);
  assert.doesNotMatch(combined, /sk-boundary/);
  assert.doesNotMatch(combined, /1234567890abcdef/);
  assert.doesNotMatch(combined, /more_tail_bytes/);
  assert.doesNotMatch(combined, /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/);
  assert.doesNotMatch(combined, /SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c/);
  assert.equal(logs.includes('[codex] recovered after auth line'), true);
  assert.equal(logs.includes('[codex] recovered after key line'), true);
  assert.equal(logs.includes('[codex] [truncated]'), true);
});

test('unsubscribes late thread/start responses after RPC timeout and clears handlers on stop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const selected = normalizeGpt56Models(RAW_MODELS)[0];
  assert.ok(selected);
  const model = selected as CodexModel;

  const sent: Array<{ id?: number; method?: string; params?: Record<string, unknown> }> = [];
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  client.resolveModel = async () => model;
  const stubChild = {
    killed: false,
    stdin: {
      writable: true,
      write(chunk: string) {
        sent.push(
          JSON.parse(chunk) as { id?: number; method?: string; params?: Record<string, unknown> },
        );
        return true;
      },
      end() {},
    },
    kill() {
      this.killed = true;
    },
  };
  const harness = client as unknown as {
    child: unknown;
    lateResultHandlers: Map<number, { handler: (result: unknown) => void; timer: NodeJS.Timeout }>;
    handleLine(line: string): void;
  };
  harness.child = stubChild;

  // 1) Late thread/start response after timeout triggers thread/unsubscribe and clears handler.
  const firstRun = client.runText('Hello', { id: model.id, model: model.model });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const firstThreadStart = sent.find((msg) => msg.method === 'thread/start');
  assert.ok(firstThreadStart && typeof firstThreadStart.id === 'number');

  t.mock.timers.tick(20_000);
  await assert.rejects(
    firstRun,
    (error: unknown) =>
      error instanceof CodexRequestTimeoutError && /thread\/start/.test(error.message),
  );
  assert.equal(harness.lateResultHandlers.size, 1);

  harness.handleLine(
    JSON.stringify({
      id: firstThreadStart.id,
      result: { thread: { id: 'thread-late-timeout' } },
    }),
  );
  assert.equal(harness.lateResultHandlers.size, 0);
  const unsubscribe = sent.find((msg) => msg.method === 'thread/unsubscribe');
  assert.deepEqual(unsubscribe?.params, { threadId: 'thread-late-timeout' });

  // 2) stop() clears pending late-result handlers without leaking timers or sending unsubscribe.
  const sentBeforeSecond = sent.length;
  const secondRun = client.runText('Hello again', { id: model.id, model: model.model });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const secondThreadStart = sent
    .slice(sentBeforeSecond)
    .find((msg) => msg.method === 'thread/start');
  assert.ok(secondThreadStart && typeof secondThreadStart.id === 'number');

  t.mock.timers.tick(20_000);
  await assert.rejects(
    secondRun,
    (error: unknown) =>
      error instanceof CodexRequestTimeoutError && /thread\/start/.test(error.message),
  );
  assert.equal(harness.lateResultHandlers.size, 1);

  await client.stop();
  assert.equal(harness.lateResultHandlers.size, 0);

  const sentBeforeLateAfterStop = sent.length;
  harness.handleLine(
    JSON.stringify({
      id: secondThreadStart.id,
      result: { thread: { id: 'thread-after-stop' } },
    }),
  );
  assert.equal(sent.length, sentBeforeLateAfterStop);
});

test('handleExit terminates a live wrapper child and grandchild process tree', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-exit-tree-'));
  const grandchildPidFile = path.join(dir, 'grandchild.pid');
  const grandchildScript = path.join(dir, 'grandchild.mjs');
  const wrapperScript = path.join(dir, 'wrapper.mjs');
  await writeFile(grandchildScript, 'setInterval(() => {}, 10_000);\n', 'utf8');
  await writeFile(
    wrapperScript,
    [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      `const child = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: 'ignore', windowsHide: true });`,
      `writeFileSync(${JSON.stringify(grandchildPidFile)}, String(child.pid), 'utf8');`,
      'process.stdin.resume();',
      'setInterval(() => {}, 10_000);',
    ].join('\n'),
    'utf8',
  );

  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  const child = spawn(process.execPath, [wrapperScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const harness = client as unknown as {
    child: typeof child | null;
    handleExit(error: Error, target: typeof child): void;
  };
  harness.child = child;

  let grandchildPid = 0;
  try {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      try {
        const raw = (await readFile(grandchildPidFile, 'utf8')).trim();
        const parsed = Number(raw);
        if (Number.isInteger(parsed) && parsed > 0) {
          grandchildPid = parsed;
          break;
        }
      } catch {
        // Wait for wrapper to spawn grandchild and write PID file.
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(grandchildPid > 0, 'expected wrapper to write grandchild PID');
    assert.equal(isProcessAlive(grandchildPid), true);

    harness.handleExit(new Error('stdin broken'), child);
    await client.stop();

    let grandchildAlive = isProcessAlive(grandchildPid);
    for (let attempt = 0; grandchildAlive && attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      grandchildAlive = isProcessAlive(grandchildPid);
    }
    assert.equal(grandchildAlive, false, 'grandchild process should be terminated by handleExit');
  } finally {
    if (grandchildPid > 0 && isProcessAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, 'SIGKILL');
      } catch {
        // Ignore cleanup errors.
      }
    }
    if (!child.killed) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore cleanup errors.
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('coalesces refreshAccountStatus, discards stale auth revival, and maps JSON-RPC codexErrorInfo', async () => {
  const sent: Array<Record<string, unknown>> = [];
  const client = new CodexAppServerClient(clientConfig(), () => undefined);
  const harness = client as unknown as {
    child: { stdin: { writable: boolean; write(line: string): void }; killed: boolean; kill(): void } | null;
    status: { ready: boolean; authMode: string | null; planType: string | null; error?: string };
    handleLine(line: string): void;
    invalidateAuthState(): void;
    refreshAccountStatus(): Promise<void>;
    request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  };
  harness.child = {
    killed: false,
    kill() {
      this.killed = true;
    },
    stdin: {
      writable: true,
      write(line: string) {
        sent.push(JSON.parse(line) as Record<string, unknown>);
      },
    },
  };

  // Concurrent refreshAccountStatus calls coalesce into one account/read RPC.
  const firstRefresh = harness.refreshAccountStatus();
  const secondRefresh = harness.refreshAccountStatus();
  assert.equal(sent.filter((msg) => msg.method === 'account/read').length, 1);

  // If auth is invalidated while account/read is in flight, stale ready=true must NOT revive auth.
  harness.invalidateAuthState();
  const accountRead = sent.find((msg) => msg.method === 'account/read');
  assert.ok(accountRead && typeof accountRead.id === 'number');
  harness.handleLine(
    JSON.stringify({
      id: accountRead.id,
      result: { account: { type: 'chatgpt', planType: 'plus' }, requiresOpenaiAuth: true },
    }),
  );
  await Promise.all([firstRefresh, secondRefresh]);
  assert.equal(harness.status.ready, false);

  // JSON-RPC error with codexErrorInfo maps to typed error and invalidates auth on Unauthorized.
  harness.status = { ready: true, authMode: 'chatgpt', planType: 'plus' };
  const authRpc = harness.request('model/list', {}, 5_000);
  const modelListMsg = sent.find((msg) => msg.method === 'model/list');
  assert.ok(modelListMsg && typeof modelListMsg.id === 'number');
  harness.handleLine(
    JSON.stringify({
      id: modelListMsg.id,
      error: { message: 'token expired', data: { codexErrorInfo: 'Unauthorized' } },
    }),
  );
  await assert.rejects(authRpc, CodexAuthenticationError);
  assert.equal(harness.status.ready, false);

  const rateRpc = harness.request('thread/start', {}, 5_000);
  const threadMsg = sent.find((msg) => msg.method === 'thread/start');
  assert.ok(threadMsg && typeof threadMsg.id === 'number');
  harness.handleLine(
    JSON.stringify({
      id: threadMsg.id,
      error: { message: 'slow down', data: { codexErrorInfo: 'RateLimitExceeded' } },
    }),
  );
  await assert.rejects(rateRpc, CodexRateLimitError);
});

test('sends turn/interrupt when turn/start responds late after RPC timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: Array<Record<string, unknown>> = [];
  const client = new CodexAppServerClient(clientConfig({ requestTimeoutMs: 60_000 }), () => undefined);
  const harness = client as unknown as {
    child: { stdin: { writable: boolean; write(line: string): void }; killed: boolean; kill(): void } | null;
    status: { ready: boolean; authMode: string | null; planType: string | null };
    modelCatalog: { models: CodexModel[]; expiresAt: number } | null;
    handleLine(line: string): void;
  };
  harness.child = {
    killed: false,
    kill() {
      this.killed = true;
    },
    stdin: {
      writable: true,
      write(line: string) {
        const msg = JSON.parse(line) as Record<string, unknown>;
        sent.push(msg);
        if (msg.method === 'thread/start' && typeof msg.id === 'number') {
          queueMicrotask(() => {
            harness.handleLine(
              JSON.stringify({ id: msg.id, result: { thread: { id: 'thread-late-turn' } } }),
            );
          });
        }
      },
    },
  };
  harness.status = { ready: true, authMode: 'chatgpt', planType: 'plus' };
  harness.modelCatalog = {
    models: [
      {
        id: 'gpt-5.6-codex',
        model: 'gpt-5.6-codex',
        displayName: 'GPT-5.6 Codex',
        isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
      },
    ],
    expiresAt: Date.now() + 60_000,
  };

  const run = client.runText('hello', { id: 'gpt-5.6-codex', model: 'gpt-5.6-codex' });
  let turnStart: Record<string, unknown> | undefined;
  for (let tick = 0; tick < 20 && !turnStart; tick += 1) {
    await Promise.resolve();
    turnStart = sent.find((msg) => msg.method === 'turn/start');
  }
  assert.ok(turnStart && typeof turnStart.id === 'number');

  // Note: waitForTurn uses requestTimeoutMs (10_000 in clientConfig), so use a longer requestTimeoutMs
  // or tick past turn/start RPC timeout (20_000).
  t.mock.timers.tick(20_000);
  await assert.rejects(run);

  harness.handleLine(
    JSON.stringify({ id: turnStart.id, result: { turn: { id: 'turn-late-1' } } }),
  );
  const interrupt = sent.find(
    (msg) =>
      msg.method === 'turn/interrupt' &&
      (msg.params as Record<string, unknown> | undefined)?.turnId === 'turn-late-1',
  );
  assert.ok(interrupt, 'expected late turn/start response to trigger turn/interrupt');
});

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function clientConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDirectory: process.cwd(),
    runtimeDirectory: process.cwd(),
    cacheFile: 'cache.jsonl',
    tokenFile: 'token.txt',
    noAuth: false,
    reasoningEffort: 'low',
    requestTimeoutMs: 10_000,
    bodyLimitBytes: 100_000,
    maxTextChars: 10_000,
    maxBatchItems: 8,
    maxConcurrentGenerations: 2,
    batchWindowMs: 1,
    cacheMaxEntries: 100,
    cachePersistent: false,
    defaultSource: 'auto',
    defaultTarget: 'ko',
    ...overrides,
  };
}
