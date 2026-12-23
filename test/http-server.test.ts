import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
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
  ModelUnavailableError,
  UnsupportedModelError,
  type StructuredRunner,
  type TextRunOptions,
} from '../src/app-server-client.js';
import { TranslationCache } from '../src/cache.js';
import type { AppConfig } from '../src/config.js';
import { GenerationQueueFullError, GenerationService } from '../src/generation-service.js';
import { createHttpServer, shutdownServer } from '../src/http-server.js';
import {
  ImageInputError,
  SafeImageInputResolver,
  type ImageInputResolver,
  type ImageResolutionOptions,
  type ResolvedImageInput,
} from '../src/image-input.js';
import { TranslationQueueFullError, TranslationService } from '../src/translation-service.js';
import type {
  CodexModel,
  CodexModelSelection,
  GenerationInputPart,
} from '../src/types.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TINY_PNG_DATA_URL = 'data:image/png;base64,' + TINY_PNG_BASE64;
const TINY_PNG_AS_JPEG_DATA_URL = 'data:image/jpeg;base64,' + TINY_PNG_BASE64;

const HTTP_MODELS: CodexModel[] = [
  model(
    'gpt-5.6-sol',
    'gpt-5.6-sol',
    true,
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    ['text', 'image'],
  ),
  model(
    'gpt-5.6-terra',
    'gpt-5.6-terra',
    false,
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    ['text', 'image'],
  ),
  model(
    'gpt-5.6-luna',
    'gpt-5.6-runtime-luna',
    false,
    ['low', 'medium', 'high', 'xhigh', 'max'],
    ['text'],
  ),
  model('gpt-5.5-codex', 'gpt-5.5-codex'),
];

class HttpFakeRunner implements StructuredRunner {
  readonly abortedPrompts: string[] = [];
  readonly structuredCalls: Array<{ model: string; prompt: string }> = [];
  rejectWaitStop: ((error: Error) => void) | null = null;
  customRunTextError: Error | null = null;
  readonly textCalls: Array<{
    developerInstructions?: string;
    historyItems: Array<Record<string, unknown>>;
    inputItems?: GenerationInputPart[];
    model: string;
    outputSchema?: Record<string, unknown>;
    prompt: string;
    reasoningEffort?: string;
    systemInstructions?: string;
  }> = [];

  async listModels(): Promise<CodexModel[]> {
    return HTTP_MODELS.map((entry) => structuredClone(entry));
  }

  async resolveModel(requested?: string): Promise<CodexModel> {
    const aliases = new Set(['codex-bridge', 'codex-translator']);
    const value = !requested || aliases.has(requested) ? 'gpt-5.6-sol' : requested;
    const selected = HTTP_MODELS.find(
      (entry) =>
        entry.model.startsWith('gpt-5.6-') &&
        (entry.id === value || entry.model === value),
    );
    if (!selected) {
      throw new UnsupportedModelError(value, HTTP_MODELS.slice(0, 3).map((entry) => entry.id));
    }
    return structuredClone(selected);
  }

  async runStructured(
    prompt: string,
    _schema: object,
    selection: CodexModelSelection,
  ): Promise<string> {
    this.structuredCalls.push({ model: selection.model, prompt });
    const values = JSON.parse(prompt.split('INPUT_JSON:\n')[1] ?? '[]') as Array<{
      source_text: string;
    }>;
    return JSON.stringify({ translations: values.map((value) => 'T:' + value.source_text) });
  }

  async runText(
    prompt: string,
    selection: CodexModelSelection,
    options: TextRunOptions = {},
  ): Promise<{
    content: string;
    usage: {
      totalTokens: number;
      inputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      reasoningOutputTokens: number;
    };
    moderated?: boolean;
  }> {
    this.textCalls.push({
      developerInstructions: options.developerInstructions,
      historyItems: structuredClone(options.historyItems ?? []),
      inputItems: options.inputItems ? structuredClone(options.inputItems) : undefined,
      model: selection.model,
      outputSchema: options.outputSchema ? structuredClone(options.outputSchema) : undefined,
      prompt,
      reasoningEffort: options.reasoningEffort,
      systemInstructions: options.systemInstructions,
    });
    if (prompt === 'CUSTOM_PRE_READY_ERROR' && this.customRunTextError) {
      throw this.customRunTextError;
    }
    await options.onReady?.();
    if (prompt === 'CUSTOM_STREAM_ERROR' && this.customRunTextError) {
      options.onDelta?.('partial');
      throw this.customRunTextError;
    }
    if (prompt === 'MODERATED') {
      options.onDelta?.('Filtered');
      return {
        content: 'Filtered',
        usage: {
          totalTokens: 15,
          inputTokens: 10,
          cachedInputTokens: 2,
          outputTokens: 5,
          reasoningOutputTokens: 1,
        },
        moderated: true,
      };
    }
    if (prompt === 'JSON_SCHEMA_REPLY') {
      const json = '{"answer":"ok"}';
      options.onDelta?.(json.slice(0, 10));
      options.onDelta?.(json.slice(10));
      return {
        content: json,
        usage: {
          totalTokens: 15,
          inputTokens: 10,
          cachedInputTokens: 2,
          outputTokens: 5,
          reasoningOutputTokens: 1,
        },
      };
    }
    if (prompt === 'FAIL') {
      options.onDelta?.('partial');
      throw new Error('synthetic generation failure');
    }
    if (prompt === 'LEAK_ERROR') {
      throw new Error(
        'Failed at C:\\Users\\alice\\token.txt with Authorization: Bearer local-secret\n    at secret (C:\\repo\\src\\main.ts:1:1)',
      );
    }
    if (prompt === 'ENOENT_ERROR') {
      throw Object.assign(
        new Error("ENOENT: no such file or directory, open 'C:\\Users\\alice\\secret.txt'"),
        { code: 'ENOENT', syscall: 'open' },
      );
    }
    if (prompt === 'WAIT') {
      return new Promise<never>((_resolve, reject) => {
        const abort = () => {
          this.abortedPrompts.push(prompt);
          reject(new Error('synthetic cancellation'));
        };
        if (options.signal?.aborted) {
          abort();
        } else {
          options.signal?.addEventListener('abort', abort, { once: true });
        }
      });
    }
    if (prompt === 'LARGE_RESPONSES') {
      const content = '한글응답'.repeat(1_500);
      for (let offset = 0; offset < content.length; offset += 600) {
        options.onDelta?.(content.slice(offset, offset + 600));
      }
      return {
        content,
        usage: {
          totalTokens: 15,
          inputTokens: 10,
          cachedInputTokens: 2,
          outputTokens: 5,
          reasoningOutputTokens: 1,
        },
      };
    }
    if (prompt === 'LARGE_CHAT') {
      const content = '한'.repeat(8_000);
      for (let offset = 0; offset < content.length; offset += 200) {
        options.onDelta?.(content.slice(offset, offset + 200));
      }
      return {
        content,
        usage: {
          totalTokens: 15,
          inputTokens: 10,
          cachedInputTokens: 2,
          outputTokens: 5,
          reasoningOutputTokens: 1,
        },
      };
    }
    if (prompt === 'WAIT_STOP') {
      return new Promise<never>((_resolve, reject) => {
        this.rejectWaitStop = reject;
      });
    }
    const parts = ['G:', prompt];
    for (const part of parts) {
      options.onDelta?.(part);
    }
    return {
      content: parts.join(''),
      usage: {
        totalTokens: 15,
        inputTokens: 10,
        cachedInputTokens: 2,
        outputTokens: 5,
        reasoningOutputTokens: 1,
      },
    };
  }
}

test('serves general OpenAI-compatible APIs and keeps translate optional', async (context) => {
  const fixture = await startFixture(context);
  const { base, runner } = fixture;

  const health = await fetch(base + '/health');
  assert.equal(health.status, 200);
  assert.equal((await health.json() as { auth_mode: string }).auth_mode, 'chatgpt');

  const root = await fetch(base + '/');
  const rootJson = (await root.json()) as { name: string; compatibility: string };
  assert.equal(rootJson.name, 'Codex Bridge');
  assert.equal(rootJson.compatibility, 'OpenAI-compatible text-output and vision-input subset');

  for (const pathName of ['/v1/models', '/v1/chat/completions', '/v1/responses']) {
    const unauthorized = await fetch(base + pathName, {
      method: pathName === '/v1/models' ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: pathName === '/v1/models' ? undefined : '{}',
    });
    assert.equal(unauthorized.status, 401);
  }

  const models = await authorizedFetch(base + '/v1/models');
  assert.deepEqual(
    ((await models.json()) as { data: Array<{ id: string }> }).data.map((entry) => entry.id),
    ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'],
  );

  const translated = await authorizedFetch(base + '/translate', {
    method: 'POST',
    body: JSON.stringify({ text: 'Hello', target: 'ko', model: 'gpt-5.6-terra' }),
  });
  assert.equal(translated.status, 200);
  const translatedJson = await translated.json() as {
    translation: string;
    translations: string[];
    cached: boolean;
    duration_ms: number;
    engine: string;
    model: string;
  };
  assert.equal(translatedJson.translation, 'T:Hello');
  assert.deepEqual(translatedJson.translations, ['T:Hello']);
  assert.equal(translatedJson.cached, false);
  assert.equal(translatedJson.engine, 'codex');
  assert.equal(translatedJson.model, 'gpt-5.6-terra');
  assert.ok(translatedJson.duration_ms >= 0);
  assert.equal(runner.structuredCalls.at(-1)?.model, 'gpt-5.6-terra');

  const completion = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'codex-bridge',
      messages: [
        { role: 'system', content: 'Answer in Korean.' },
        { role: 'developer', content: 'Be concise.' },
        { role: 'assistant', content: 'Ready.' },
        { role: 'user', content: 'Hello' },
      ],
    }),
  });
  const completionJson = await completion.json() as {
    model: string;
    choices: Array<{ message: { content: string } }>;
    usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  };
  assert.equal(completionJson.model, 'gpt-5.6-sol');
  assert.equal(completionJson.choices[0]?.message.content, 'G:Hello');
  assert.deepEqual(completionJson.usage, {
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
    prompt_tokens_details: { cached_tokens: 2, audio_tokens: 0 },
    completion_tokens_details: {
      reasoning_tokens: 1,
      audio_tokens: 0,
      accepted_prediction_tokens: 0,
      rejected_prediction_tokens: 0,
    },
  });
  assert.equal(runner.textCalls.at(-1)?.prompt, 'Hello');
  assert.equal(runner.textCalls.at(-1)?.systemInstructions, 'Answer in Korean.');
  assert.equal(runner.textCalls.at(-1)?.developerInstructions, 'Be concise.');
  assert.deepEqual(runner.textCalls.at(-1)?.historyItems, [
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Ready.' }],
    },
  ]);

  const response = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({
      model: 'gpt-5.6-luna',
      instructions: 'Answer briefly.',
      input: [
        { type: 'message', role: 'system', content: 'Answer in Korean.' },
        { type: 'message', role: 'user', content: 'Status?' },
      ],
    }),
  });
  const responseJson = await response.json() as {
    object: string;
    output_text: string;
    model: string;
    output: Array<{ content: Array<{ text: string }> }>;
    usage: { total_tokens: number; input_tokens: number; output_tokens: number };
  };
  assert.equal(responseJson.object, 'response');
  assert.equal(responseJson.model, 'gpt-5.6-luna');
  assert.equal(responseJson.output_text, 'G:Status?');
  assert.equal(responseJson.output[0]?.content[0]?.text, 'G:Status?');
  assert.equal(responseJson.usage.total_tokens, 15);
  assert.equal(responseJson.usage.input_tokens, 10);
  assert.equal(responseJson.usage.output_tokens, 5);
  assert.equal(runner.textCalls.at(-1)?.model, 'gpt-5.6-runtime-luna');
  assert.equal(runner.textCalls.at(-1)?.systemInstructions, 'Answer in Korean.');
  assert.equal(runner.textCalls.at(-1)?.developerInstructions, 'Answer briefly.');
  assert.deepEqual(runner.textCalls.at(-1)?.historyItems, []);
});

test('streams real Chat deltas and typed Responses events in order', async (context) => {
  const { base, runner } = await startFixture(context);

  const chat = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      stream_options: { include_usage: true },
      model: 'gpt-5.6-luna',
      max_tokens: 1024,
      temperature: 0,
      top_p: 0.3,
      reasoning_effort: 'xhign',
      thinking: { type: 'enabled' },
      messages: [
        { role: 'system', content: 'Stream in Korean.' },
        { role: 'developer', content: 'Keep it short.' },
        { role: 'user', content: 'Hello' },
      ],
    }),
  });
  assert.match(chat.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.equal(
    chat.headers.get('x-codex-bridge-advisory-parameters'),
    'max_tokens, temperature, top_p',
  );
  assert.equal(chat.headers.get('x-codex-bridge-reasoning-effort'), 'xhigh');
  assert.equal(chat.headers.get('x-codex-bridge-reasoning-fallback'), null);
  const chatFrames = parseDataFrames(await chat.text());
  assert.equal(chatFrames.at(-1), '[DONE]');
  const chatChunks = chatFrames.slice(0, -1).map((frame) => JSON.parse(frame));
  assert.equal(chatChunks[0].choices[0].delta.role, 'assistant');
  assert.equal(chatChunks[0].usage, null);
  assert.ok(chatChunks.slice(1, -1).every((chunk) => chunk.usage === null));
  assert.equal(
    chatChunks.slice(1, -2).map((chunk) => chunk.choices[0].delta.content ?? '').join(''),
    'G:Hello',
  );
  assert.equal(chatChunks.at(-2).choices[0].finish_reason, 'stop');
  assert.equal(chatChunks.at(-2).usage, null);
  assert.deepEqual(chatChunks.at(-1).choices, []);
  assert.equal(chatChunks.at(-1).usage.total_tokens, 15);
  assert.equal(runner.textCalls.at(-1)?.model, 'gpt-5.6-runtime-luna');
  assert.equal(runner.textCalls.at(-1)?.reasoningEffort, 'xhigh');
  assert.equal(runner.textCalls.at(-1)?.systemInstructions, 'Stream in Korean.');
  assert.equal(runner.textCalls.at(-1)?.developerInstructions, 'Keep it short.');

  const responses = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      model: 'gpt-5.6-sol',
      instructions: 'Keep it short.',
      input: 'Hello',
      reasoning: { effort: 'high' },
    }),
  });
  assert.equal(responses.headers.get('x-codex-bridge-reasoning-effort'), 'high');
  const responseEvents = parseTypedEvents(await responses.text());
  assert.deepEqual(responseEvents.map((entry) => entry.type), [
    'response.created',
    'response.in_progress',
    'response.output_item.added',
    'response.content_part.added',
    'response.output_text.delta',
    'response.output_text.delta',
    'response.output_text.done',
    'response.content_part.done',
    'response.output_item.done',
    'response.completed',
  ]);
  assert.deepEqual(
    responseEvents.map((entry) => entry.data.sequence_number),
    responseEvents.map((_, index) => index),
  );
  assert.equal(
    responseEvents
      .filter((entry) => entry.type === 'response.output_text.delta')
      .map((entry) => entry.data.delta)
      .join(''),
    'G:Hello',
  );
  assert.ok(!responseEvents.some((entry) => JSON.stringify(entry.data).includes('[DONE]')));
  const responseSnapshots = responseEvents
    .map((entry) => entry.data.response as { reasoning?: { effort?: string } } | undefined)
    .filter((entry): entry is { reasoning: { effort?: string } } => entry !== undefined);
  assert.ok(responseSnapshots.length >= 3);
  assert.ok(responseSnapshots.every((entry) => entry.reasoning.effort === 'high'));
  assert.equal(runner.textCalls.at(-1)?.reasoningEffort, 'high');
  assert.equal(runner.textCalls.at(-1)?.developerInstructions, 'Keep it short.');
});

test('accepts validated max token aliases used by OpenAI-compatible clients', async (context) => {
  const { base } = await startFixture(context);

  const chat = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      max_completion_tokens: 2048,
      messages: [{ role: 'user', content: 'Hello' }],
    }),
  });
  assert.equal(chat.status, 200);
  assert.equal(
    chat.headers.get('x-codex-bridge-advisory-parameters'),
    'max_completion_tokens',
  );

  const response = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({ max_output_tokens: 512, input: 'Hello' }),
  });
  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get('x-codex-bridge-advisory-parameters'),
    'max_output_tokens',
  );

  const unspecified = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      max_tokens: null,
      temperature: null,
      top_p: null,
      messages: [{ role: 'user', content: 'Hello' }],
    }),
  });
  assert.equal(unspecified.status, 200);
  assert.equal(unspecified.headers.get('x-codex-bridge-advisory-parameters'), null);
});

test('maps Luna thinking controls and echoes the effective Responses effort', async (context) => {
  const { base, runner } = await startFixture(context);

  const chat = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'gpt-5.6-luna',
      reasoning_effort: 'high',
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: 'Hello' }],
    }),
  });
  assert.equal(chat.status, 200);
  assert.equal(chat.headers.get('x-codex-bridge-reasoning-effort'), 'low');
  assert.equal(
    chat.headers.get('x-codex-bridge-reasoning-fallback'),
    'thinking.disabled:none->low',
  );
  assert.equal(runner.textCalls.at(-1)?.reasoningEffort, 'low');

  const response = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({
      model: 'gpt-5.6-sol',
      input: 'Hello',
      reasoning: { effort: 'max', summary: null },
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { reasoning: { effort: string; summary: null } };
  assert.deepEqual(body.reasoning, { effort: 'max', summary: null });
  assert.equal(response.headers.get('x-codex-bridge-reasoning-effort'), 'max');
  assert.equal(runner.textCalls.at(-1)?.reasoningEffort, 'max');
});

test('rejects invalid and model-specific reasoning controls before SSE starts', async (context) => {
  const { base, runner } = await startFixture(context);
  const cases: Array<{ path: string; body: Record<string, unknown> }> = [
    {
      path: '/v1/chat/completions',
      body: { reasoning_effort: 42 },
    },
    {
      path: '/v1/chat/completions',
      body: { reasoning_effort: 'extreme' },
    },
    {
      path: '/v1/chat/completions',
      body: { model: 'gpt-5.6-luna', reasoning_effort: 'none' },
    },
    {
      path: '/v1/chat/completions',
      body: { reasoning_effort: 'none', thinking: { type: 'enabled' } },
    },
    {
      path: '/v1/chat/completions',
      body: { thinking: 'enabled' },
    },
    {
      path: '/v1/chat/completions',
      body: { thinking: {} },
    },
    {
      path: '/v1/chat/completions',
      body: { thinking: { type: 'auto' } },
    },
    {
      path: '/v1/chat/completions',
      body: { thinking: { type: 'enabled', budget_tokens: 1 } },
    },
    {
      path: '/v1/responses',
      body: { reasoning: 'high' },
    },
    {
      path: '/v1/responses',
      body: { reasoning: { effort: 42 } },
    },
    {
      path: '/v1/responses',
      body: { reasoning: { effort: 'high', summary: 'auto' } },
    },
  ];
  for (const fixture of cases) {
    const isChat = fixture.path.endsWith('/chat/completions');
    const response = await authorizedFetch(base + fixture.path, {
      method: 'POST',
      body: JSON.stringify({
        ...fixture.body,
        ...(isChat
          ? { messages: [{ role: 'user', content: 'Hello' }] }
          : { input: 'Hello' }),
      }),
    });
    assert.equal(response.status, 400, JSON.stringify(fixture.body));
  }

  const callsBefore = runner.textCalls.length;
  const unsupported = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      model: 'gpt-5.6-luna',
      max_tokens: 10,
      reasoning_effort: 'ultra',
      messages: [{ role: 'user', content: 'Hello' }],
    }),
  });
  assert.equal(unsupported.status, 400);
  assert.match(unsupported.headers.get('content-type') ?? '', /application\/json/);
  assert.equal(unsupported.headers.get('x-codex-bridge-advisory-parameters'), null);
  assert.equal(unsupported.headers.get('x-codex-bridge-reasoning-effort'), null);
  const error = await unsupported.json() as { error: { message: string; type: string } };
  assert.equal(error.error.type, 'invalid_request_error');
  assert.match(error.error.message, /ultra.*gpt-5\.6-luna.*low.*max/i);
  assert.equal(runner.textCalls.length, callsBefore);
});

test('rejects unsupported multimodal, tool, stateful, and invalid model requests', async (context) => {
  const { base } = await startFixture(context);
  const cases: Array<{ path: string; body: unknown }> = [
    {
      path: '/v1/chat/completions',
      body: { messages: [{ role: 'user', content: 'Hi' }], tools: [{ type: 'function' }] },
    },
    {
      path: '/v1/chat/completions',
      body: { messages: [{ role: 'user', content: 'Hi' }], max_tokens: 0 },
    },
    {
      path: '/v1/chat/completions',
      body: {
        messages: [{ role: 'user', content: 'Hi' }],
        max_completion_tokens: 1.5,
      },
    },
    {
      path: '/v1/chat/completions',
      body: { messages: [{ role: 'user', content: 'Hi' }], temperature: 2.1 },
    },
    {
      path: '/v1/chat/completions',
      body: { messages: [{ role: 'user', content: 'Hi' }], top_p: '0.3' },
    },
    {
      path: '/v1/chat/completions',
      body: {
        messages: [
          { role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] },
        ],
      },
    },
    {
      path: '/v1/chat/completions',
      body: {
        model: 'gpt-5.6-luna',
        messages: [
          { role: 'user', content: [{ type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } }] },
        ],
      },
    },
    {
      path: '/v1/chat/completions',
      body: {
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } }],
          },
          { role: 'user', content: 'Hi' },
        ],
      },
    },
    {
      path: '/v1/chat/completions',
      body: {
        messages: [{ role: 'user', content: [{ type: 'input_audio', data: 'abc' }] }],
      },
    },
    {
      path: '/v1/chat/completions',
      body: {
        messages: [{ role: 'user', content: [{ type: 'file', file: { file_id: 'f1' } }] }],
      },
    },
    { path: '/v1/chat/completions', body: { model: 'gpt-5.5-codex', messages: [] } },
    { path: '/v1/responses', body: { input: 'Hi', store: true } },
    { path: '/v1/responses', body: { input: 'Hi', max_output_tokens: -1 } },
    { path: '/v1/responses', body: { input: 'Hi', previous_response_id: 'resp_old' } },
    {
      path: '/v1/responses',
      body: {
        input: [
          {
            role: 'user',
            content: [{ type: 'input_image', file_id: 'file-123' }],
          },
        ],
      },
    },
    {
      path: '/v1/responses',
      body: {
        model: 'gpt-5.6-luna',
        input: [
          {
            role: 'user',
            content: [{ type: 'input_image', image_url: TINY_PNG_DATA_URL }],
          },
        ],
      },
    },
  ];
  for (const fixture of cases) {
    const response = await authorizedFetch(base + fixture.path, {
      method: 'POST',
      body: JSON.stringify(fixture.body),
    });
    assert.equal(response.status, 400, fixture.path + ': ' + JSON.stringify(fixture.body));
  }
});

test('treats explicit null compatibility fields as unspecified without weakening junk rejection', async (context) => {
  const { base, runner } = await startFixture(context);

  const chat = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: null,
      n: null,
      tools: null,
      tool_choice: null,
      modalities: null,
      response_format: null,
      stream_options: null,
      messages: [{ role: 'user', content: 'Hi' }],
    }),
  });
  assert.equal(chat.status, 200);
  const chatJson = await chat.json() as { choices: Array<{ message: { content: string } }> };
  assert.equal(chatJson.choices[0]?.message.content, 'G:Hi');
  assert.equal(runner.textCalls.at(-1)?.model, 'gpt-5.6-sol');

  const responses = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({
      input: 'Hi',
      model: null,
      instructions: null,
      tools: null,
      tool_choice: null,
      parallel_tool_calls: null,
      text: null,
    }),
  });
  assert.equal(responses.status, 200);
  const responsesJson = await responses.json() as { output_text: string; model: string };
  assert.equal(responsesJson.output_text, 'G:Hi');
  assert.equal(responsesJson.model, 'gpt-5.6-sol');
  assert.equal(runner.textCalls.at(-1)?.systemInstructions, undefined);

  const translate = await authorizedFetch(base + '/translate', {
    method: 'POST',
    body: JSON.stringify({
      text: 'Hello',
      model: null,
      source: null,
      source_lang: null,
      target: null,
      target_lang: null,
      style: null,
      context: null,
      glossary: null,
    }),
  });
  assert.equal(translate.status, 200);
  const translateJson = await translate.json() as { translation: string; model: string };
  assert.equal(translateJson.translation, 'T:Hello');
  assert.equal(translateJson.model, 'gpt-5.6-sol');

  const rejects: Array<{ path: string; body: Record<string, unknown> }> = [
    {
      path: '/v1/chat/completions',
      body: { messages: [{ role: 'user', content: 'Hi' }], tools: [{ type: 'function' }] },
    },
    {
      path: '/v1/chat/completions',
      body: { messages: [{ role: 'user', content: 'Hi' }], tool_choice: 'auto' },
    },
    {
      path: '/v1/chat/completions',
      body: { messages: [{ role: 'user', content: 'Hi' }], n: 2 },
    },
    {
      path: '/v1/chat/completions',
      body: { messages: [{ role: 'user', content: 'Hi' }], modalities: ['image'] },
    },
    {
      path: '/v1/chat/completions',
      body: { messages: [{ role: 'user', content: 'Hi' }], response_format: { type: 'json_object' } },
    },
    {
      path: '/v1/chat/completions',
      body: {
        messages: [{ role: 'user', content: 'Hi' }],
        stream: true,
        stream_options: { include_usage: 'yes' },
      },
    },
    {
      path: '/v1/responses',
      body: { input: 'Hi', tools: [{ type: 'function' }] },
    },
    {
      path: '/v1/responses',
      body: { input: 'Hi', tool_choice: 'auto' },
    },
    {
      path: '/v1/responses',
      body: { input: 'Hi', parallel_tool_calls: true },
    },
    {
      path: '/v1/responses',
      body: { input: 'Hi', text: 'not-an-object' },
    },
    {
      path: '/translate',
      body: { text: 'Hello', style: 5 },
    },
    {
      path: '/translate',
      body: { text: 'Hello', context: [1] },
    },
    {
      path: '/translate',
      body: { text: 'Hello', glossary: [] },
    },
  ];
  for (const fixture of rejects) {
    const response = await authorizedFetch(base + fixture.path, {
      method: 'POST',
      body: JSON.stringify(fixture.body),
    });
    assert.equal(response.status, 400, fixture.path + ': ' + JSON.stringify(fixture.body));
  }
});

test('terminates failed streams without a successful completion marker', async (context) => {
  const { base } = await startFixture(context);
  const chat = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      messages: [{ role: 'user', content: 'FAIL' }],
    }),
  });
  const chatText = await chat.text();
  assert.match(chatText, /synthetic generation failure/);
  assert.doesNotMatch(chatText, /"finish_reason":"stop"/);
  assert.doesNotMatch(chatText, /data: \[DONE\]/);

  const response = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({ stream: true, input: 'FAIL' }),
  });
  const events = parseTypedEvents(await response.text());
  assert.deepEqual(events.slice(-2).map((entry) => entry.type), ['error', 'response.failed']);
  assert.ok(!events.some((entry) => entry.type === 'response.completed'));
});

test('cancels a non-streaming Codex generation when the client disconnects', async (context) => {
  const { base, runner } = await startFixture(context);
  const controller = new AbortController();
  const pending = authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    signal: controller.signal,
    body: JSON.stringify({ messages: [{ role: 'user', content: 'WAIT' }] }),
  });
  await eventually(() => runner.textCalls.some((call) => call.prompt === 'WAIT'));
  controller.abort();
  await assert.rejects(pending, /abort/i);
  await eventually(() => runner.abortedPrompts.includes('WAIT'));
});

test('blocks DNS rebinding, external origins, cross-site fetches, and invalid request URLs', async (context) => {
  for (const localToken of ['local-secret', null]) {
    const { port } = await startFixture(context, { localToken });

    for (const badHost of ['evil.com:8765', '127.0.0.1.evil.com:8765', '127.0.0.1:99999']) {
      for (const routePath of ['/', '/health', '/v1/models']) {
        const res = await rawHttpRequest(port, {
          path: routePath,
          headers: {
            host: badHost,
            ...(localToken ? { authorization: 'Bearer ' + localToken } : {}),
          },
        });
        assert.equal(res.status, 403, `expected 403 for Host=${badHost} on ${routePath}`);
      }
    }

    for (const badOrigin of ['https://evil.com', 'null', 'http://localhost.evil.com']) {
      const res = await rawHttpRequest(port, {
        path: '/health',
        headers: {
          host: '127.0.0.1:' + port,
          origin: badOrigin,
        },
      });
      assert.equal(res.status, 403, `expected 403 for Origin=${badOrigin}`);
    }

    const crossSite = await rawHttpRequest(port, {
      path: '/health',
      headers: {
        host: '127.0.0.1:' + port,
        'sec-fetch-site': 'cross-site',
      },
    });
    assert.equal(crossSite.status, 403);

    const allowedOrigin = await rawHttpRequest(port, {
      path: '/health',
      headers: {
        host: 'localhost:' + port,
        origin: 'http://localhost:3000',
      },
    });
    assert.equal(allowedOrigin.status, 200);
    assert.equal(allowedOrigin.headers['access-control-allow-origin'], undefined);
    assert.equal(allowedOrigin.headers['x-content-type-options'], 'nosniff');
    assert.equal(allowedOrigin.headers['cache-control'], 'no-store');
  }

  const { port } = await startFixture(context);
  const badUrl = await rawHttpRequest(port, {
    path: '//evil.com/health',
    headers: {
      host: '127.0.0.1:' + port,
      authorization: 'Bearer local-secret',
    },
  });
  assert.equal(badUrl.status, 400);

  const unauth = await rawHttpRequest(port, {
    path: '/v1/models',
    headers: { host: '127.0.0.1:' + port },
  });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers['www-authenticate'], 'Bearer');
});

test('enforces 413 body limits for both Content-Length and chunked uploads', async (context) => {
  const { base, port } = await startFixture(context, { bodyLimitBytes: 128 });

  const contentLengthOver = await rawHttpRequest(port, {
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      host: '127.0.0.1:' + port,
      authorization: 'Bearer local-secret',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'x'.repeat(256) }],
    }),
  });
  assert.equal(contentLengthOver.status, 413);
  assert.equal(
    (JSON.parse(contentLengthOver.body) as { error: { type: string } }).error.type,
    'invalid_request_error',
  );

  const fetchOver = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'x'.repeat(512) }],
    }),
  });
  assert.equal(fetchOver.status, 413);

  const chunkedOver = await rawHttpRequest(port, {
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      host: '127.0.0.1:' + port,
      authorization: 'Bearer local-secret',
      'content-type': 'application/json',
      'transfer-encoding': 'chunked',
    },
    chunks: Array.from({ length: 10 }, () => Buffer.from('a'.repeat(32))),
  });
  assert.equal(chunkedOver.status, 413);
  assert.equal(
    (JSON.parse(chunkedOver.body) as { error: { type: string } }).error.type,
    'invalid_request_error',
  );
});

test('rejects store, parallel_tool_calls, and invalid metadata while preserving tools=disabled', async (context) => {
  const { base } = await startFixture(context);
  const invalidCases: Array<{ path: string; body: Record<string, unknown> }> = [
    {
      path: '/v1/chat/completions',
      body: { store: true, messages: [{ role: 'user', content: 'Hi' }] },
    },
    {
      path: '/v1/chat/completions',
      body: { parallel_tool_calls: true, messages: [{ role: 'user', content: 'Hi' }] },
    },
    {
      path: '/v1/chat/completions',
      body: { tool_choice: 'auto', messages: [{ role: 'user', content: 'Hi' }] },
    },
    {
      path: '/v1/responses',
      body: { input: 'Hi', store: 'true' },
    },
    {
      path: '/v1/responses',
      body: { input: 'Hi', background: 'true' },
    },
    {
      path: '/v1/responses',
      body: { input: 'Hi', metadata: ['bad'] },
    },
    {
      path: '/v1/responses',
      body: { input: 'Hi', metadata: { count: 1 } },
    },
    {
      path: '/v1/responses',
      body: { input: 'Hi', metadata: { key: 'x'.repeat(513) } },
    },
  ];
  for (const entry of invalidCases) {
    const res = await authorizedFetch(base + entry.path, {
      method: 'POST',
      body: JSON.stringify(entry.body),
    });
    assert.equal(res.status, 400, entry.path + ': ' + JSON.stringify(entry.body));
  }
});

test('rejects unsupported background, truncation, include, stateful, and modality fields', async (context) => {
  const { base } = await startFixture(context);
  const invalidCases: Array<{ path: string; body: Record<string, unknown> }> = [
    {
      path: '/v1/chat/completions',
      body: { background: true, messages: [{ role: 'user', content: 'Hi' }] },
    },
    {
      path: '/v1/chat/completions',
      body: { truncation: 'auto', messages: [{ role: 'user', content: 'Hi' }] },
    },
    {
      path: '/v1/chat/completions',
      body: { include: ['reasoning.encrypted_content'], messages: [{ role: 'user', content: 'Hi' }] },
    },
    {
      path: '/v1/chat/completions',
      body: { previous_response_id: 'resp_old', messages: [{ role: 'user', content: 'Hi' }] },
    },
    {
      path: '/v1/chat/completions',
      body: { conversation: 'conv_old', messages: [{ role: 'user', content: 'Hi' }] },
    },
    {
      path: '/v1/responses',
      body: { input: 'Hi', functions: [{ name: 'f' }] },
    },
    {
      path: '/v1/responses',
      body: { input: 'Hi', function_call: { name: 'f' } },
    },
    {
      path: '/v1/responses',
      body: { input: 'Hi', audio: { voice: 'alloy' } },
    },
    {
      path: '/v1/responses',
      body: { input: 'Hi', seed: 1 },
    },
    {
      path: '/v1/responses',
      body: { input: 'Hi', modalities: ['image'] },
    },
  ];
  for (const entry of invalidCases) {
    const response = await authorizedFetch(base + entry.path, {
      method: 'POST',
      body: JSON.stringify(entry.body),
    });
    assert.equal(response.status, 400, entry.path + ': ' + JSON.stringify(entry.body));
  }

  const acceptedChat = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      background: false,
      truncation: 'disabled',
      include: [],
      messages: [{ role: 'user', content: 'Hi' }],
    }),
  });
  assert.equal(acceptedChat.status, 200);

  const acceptedResponses = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({ input: 'Hi', modalities: ['text'] }),
  });
  assert.equal(acceptedResponses.status, 200);
});

test('redacts secrets, filesystem paths, OS errors, and stack traces across HTTP, SSE, and health', async (context) => {
  const { base } = await startFixture(context, {
    status: {
      async getStatus() {
        return {
          ready: false,
          authMode: null,
          planType: null,
          error: 'Auth failed Bearer health-secret-123 at C:\\Users\\alice\\auth.json',
        };
      },
    },
  });

  const health = await fetch(base + '/health');
  assert.equal(health.status, 503);
  const healthJson = (await health.json()) as { error: string };
  assert.doesNotMatch(healthJson.error, /health-secret-123|alice|auth\.json/);
  assert.match(healthJson.error, /\[REDACTED\]/);
  assert.match(healthJson.error, /\[path\]/);

  const enoentRes = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ messages: [{ role: 'user', content: 'ENOENT_ERROR' }] }),
  });
  assert.equal(enoentRes.status, 500);
  const enoentJson = (await enoentRes.json()) as { error: { message: string } };
  assert.equal(enoentJson.error.message, 'Internal server error');

  const leakHttp = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ messages: [{ role: 'user', content: 'LEAK_ERROR' }] }),
  });
  assert.equal(leakHttp.status, 500);
  const leakHttpText = await leakHttp.text();
  assert.doesNotMatch(leakHttpText, /local-secret|alice|main\.ts|at secret/);
  assert.match(leakHttpText, /\[REDACTED\]/);
  assert.match(leakHttpText, /\[path\]/);

  const leakSse = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({ stream: true, input: 'LEAK_ERROR' }),
  });
  const leakSseText = await leakSse.text();
  assert.doesNotMatch(leakSseText, /local-secret|alice|main\.ts|at secret/);
  assert.match(leakSseText, /\[REDACTED\]/);
  assert.match(leakSseText, /\[path\]/);
});

test('streams large Responses and Chat payloads past the 16 KiB socket high-water mark', async (context) => {
  const { base } = await startFixture(context);
  const largeInstructions = 'Rule '.repeat(2_000);
  const expectedResponsesContent = '한글응답'.repeat(1_500);

  const responses = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      instructions: largeInstructions,
      input: 'LARGE_RESPONSES',
    }),
  });
  assert.equal(responses.status, 200);
  const responseEvents = parseTypedEvents(await responses.text());
  assert.equal(responseEvents[0]?.type, 'response.created');
  assert.equal(responseEvents.at(-4)?.type, 'response.output_text.done');
  assert.equal(responseEvents.at(-3)?.type, 'response.content_part.done');
  assert.equal(responseEvents.at(-2)?.type, 'response.output_item.done');
  assert.equal(responseEvents.at(-1)?.type, 'response.completed');
  assert.equal(responseEvents.at(-1)?.data.response.output_text, expectedResponsesContent);
  assert.equal(
    responseEvents
      .filter((entry) => entry.type === 'response.output_text.delta')
      .map((entry) => entry.data.delta)
      .join(''),
    expectedResponsesContent,
  );
  assert.ok(!responseEvents.some((entry) => entry.type === 'error' || entry.type === 'response.failed'));

  const expectedChatContent = '한'.repeat(8_000);
  const chat = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      messages: [{ role: 'user', content: 'LARGE_CHAT' }],
    }),
  });
  assert.equal(chat.status, 200);
  const chatFrames = parseDataFrames(await chat.text());
  assert.equal(chatFrames.at(-1), '[DONE]');
  const chatChunks = chatFrames.slice(0, -1).map((frame) => JSON.parse(frame));
  assert.equal(chatChunks.at(-1).choices[0].finish_reason, 'stop');
  assert.equal(
    chatChunks.slice(1, -1).map((chunk) => chunk.choices[0].delta.content ?? '').join(''),
    expectedChatContent,
  );
});

test('shuts down cleanly while a streaming generation is in flight', async (context) => {
  const { base, runner, server } = await startFixture(context);
  const pendingResponse = authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      messages: [{ role: 'user', content: 'WAIT_STOP' }],
    }),
  }).then((response) => response.text());

  await eventually(() => runner.rejectWaitStop !== null);

  let backendStopped = false;
  await shutdownServer(server, async () => {
    backendStopped = true;
    runner.rejectWaitStop?.(new Error('Codex app-server stopped'));
  });

  const body = await pendingResponse;
  assert.equal(backendStopped, true);
  assert.match(body, /Codex app-server stopped/);
  assert.doesNotMatch(body, /data: \[DONE\]/);
});

test('skips starting generation when the client disconnects during model preparation', async (context) => {
  const { base, runner, server } = await startFixture(context);
  const originalResolveModel = runner.resolveModel.bind(runner);

  const runDisconnectedRequest = async (
    pathName: string,
    payload: Record<string, unknown>,
  ): Promise<void> => {
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    let releaseResolve!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    let resolveResponseClosed!: () => void;
    const responseClosed = new Promise<void>((resolve) => {
      resolveResponseClosed = resolve;
    });

    runner.resolveModel = async (requested?: string) => {
      resolveStarted();
      await release;
      return originalResolveModel(requested);
    };
    server.once('request', (_req, res) => {
      res.once('close', () => resolveResponseClosed());
    });

    const controller = new AbortController();
    const pending = authorizedFetch(base + pathName, {
      method: 'POST',
      signal: controller.signal,
      body: JSON.stringify(payload),
    });

    await started;
    controller.abort();
    await assert.rejects(pending, /abort/i);
    await responseClosed;
    releaseResolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  };

  try {
    await runDisconnectedRequest('/v1/chat/completions', {
      messages: [{ role: 'user', content: 'DISCONNECTED_CHAT' }],
    });
    assert.equal(runner.textCalls.length, 0);

    await runDisconnectedRequest('/v1/responses', {
      stream: true,
      input: 'DISCONNECTED_STREAM',
    });
    assert.equal(runner.textCalls.length, 0);
  } finally {
    runner.resolveModel = originalResolveModel;
  }
});

test('supports Chat and Responses vision sync and SSE, detail fallback headers, PNG-as-JPEG canonicalization, and pre-SSE text-only rejection', async (context) => {
  const realResolver = new SafeImageInputResolver();
  const remoteCalls: string[] = [];
  const fakeResolver: ImageInputResolver = {
    async resolve(reference: string, options: ImageResolutionOptions): Promise<ResolvedImageInput> {
      if (reference.startsWith('data:')) {
        return realResolver.resolve(reference, options);
      }
      remoteCalls.push(reference);
      return { dataUrl: TINY_PNG_DATA_URL, byteLength: 512 };
    },
  };
  const { base, runner } = await startFixture(context, { imageResolver: fakeResolver });

  const chatSync = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'gpt-5.6-sol',
      messages: [
        {
          role: 'user',
          name: 'pocket_user',
          content: [
            { type: 'text', text: 'History image' },
            { type: 'image_url', image_url: { url: TINY_PNG_AS_JPEG_DATA_URL, detail: 'low' } },
          ],
        },
        {
          role: 'assistant',
          content: 'Seen.',
          refusal: null,
          annotations: [],
        },
        {
          role: 'user',
          name: 'pocket_user',
          content: [
            { type: 'text', text: 'Translate this panel' },
            { type: 'image_url', image_url: { url: 'https://cdn.example/panel.png', detail: 'auto' } },
          ],
        },
        { role: 'system', content: 'Keep it natural.' },
      ],
    }),
  });
  assert.equal(chatSync.status, 200);
  assert.equal(chatSync.headers.get('x-codex-bridge-image-detail-fallback'), 'low->high');
  assert.deepEqual(remoteCalls, ['https://cdn.example/panel.png']);
  const lastCall = runner.textCalls.at(-1);
  assert.deepEqual(lastCall?.historyItems, [
    {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: '[speaker: pocket_user]\nHistory image' },
        { type: 'input_image', image_url: TINY_PNG_DATA_URL, detail: 'high' },
      ],
    },
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Seen.' }],
    },
  ]);
  assert.deepEqual(lastCall?.inputItems, [
    { type: 'text', text: '[speaker: pocket_user]\nTranslate this panel' },
    { type: 'image', url: TINY_PNG_DATA_URL, detail: 'original' },
  ]);
  assert.equal(lastCall?.systemInstructions, 'Keep it natural.');

  const chatSse = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      stream_options: { include_usage: true },
      model: 'gpt-5.6-sol',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Stream vision' },
            { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL, detail: 'low' } },
          ],
        },
      ],
    }),
  });
  assert.equal(chatSse.status, 200);
  assert.match(chatSse.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.equal(chatSse.headers.get('x-codex-bridge-image-detail-fallback'), 'low->high');
  const chatFrames = parseDataFrames(await chatSse.text());
  assert.equal(chatFrames.at(-1), '[DONE]');
  const chatChunks = chatFrames.slice(0, -1).map((frame) => JSON.parse(frame));
  assert.equal(chatChunks[0].choices[0].delta.role, 'assistant');
  assert.equal(chatChunks[0].usage, null);
  assert.equal(chatChunks.at(-2).choices[0].finish_reason, 'stop');
  assert.equal(chatChunks.at(-2).usage, null);
  assert.deepEqual(chatChunks.at(-1).choices, []);
  assert.equal(chatChunks.at(-1).usage.total_tokens, 15);

  const responsesSse = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      model: 'gpt-5.6-sol',
      input: [
        {
          type: 'message',
          id: 'msg_1',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Earlier', annotations: [], logprobs: [] }],
        },
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_image', image_url: TINY_PNG_DATA_URL },
            { type: 'input_text', text: 'Describe' },
          ],
        },
      ],
    }),
  });
  assert.equal(responsesSse.status, 200);
  assert.equal(responsesSse.headers.get('x-codex-bridge-image-detail-fallback'), null);
  const events = parseTypedEvents(await responsesSse.text());
  assert.deepEqual(events.map((entry) => entry.type), [
    'response.created',
    'response.in_progress',
    'response.output_item.added',
    'response.content_part.added',
    'response.output_text.delta',
    'response.output_text.delta',
    'response.output_text.done',
    'response.content_part.done',
    'response.output_item.done',
    'response.completed',
  ]);
  assert.deepEqual(runner.textCalls.at(-1)?.inputItems, [
    { type: 'image', url: TINY_PNG_DATA_URL, detail: 'original' },
    { type: 'text', text: 'Describe' },
  ]);

  const callsBeforeReject = runner.textCalls.length;
  const textOnlySse = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      model: 'gpt-5.6-luna',
      messages: [
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } }],
        },
      ],
    }),
  });
  assert.equal(textOnlySse.status, 400);
  assert.match(textOnlySse.headers.get('content-type') ?? '', /application\/json/);
  assert.equal(runner.textCalls.length, callsBeforeReject);
});

test('supports Structured Outputs json_schema on Chat and Responses and rejects invalid formats', async (context) => {
  const { base, runner } = await startFixture(context);
  const schema = {
    type: 'object',
    properties: { answer: { type: 'string' } },
    required: ['answer'],
    additionalProperties: false,
  };

  const chatJson = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'gpt-5.6-sol',
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'qa_response',
          description: 'Structured QA reply',
          schema,
          strict: true,
        },
      },
      messages: [{ role: 'user', content: 'JSON_SCHEMA_REPLY' }],
    }),
  });
  assert.equal(chatJson.status, 200);
  const chatBody = (await chatJson.json()) as { choices: Array<{ message: { content: string } }> };
  assert.equal(chatBody.choices[0]?.message.content, '{"answer":"ok"}');
  assert.deepEqual(runner.textCalls.at(-1)?.outputSchema, schema);

  const chatSse = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      model: 'gpt-5.6-sol',
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'qa_response', schema },
      },
      messages: [{ role: 'user', content: 'JSON_SCHEMA_REPLY' }],
    }),
  });
  assert.equal(chatSse.status, 200);
  const chatSseFrames = parseDataFrames(await chatSse.text());
  assert.equal(chatSseFrames.at(-1), '[DONE]');
  const chatSseChunks = chatSseFrames.slice(0, -1).map((frame) => JSON.parse(frame));
  assert.equal(
    chatSseChunks.slice(1, -1).map((chunk) => chunk.choices[0].delta.content ?? '').join(''),
    '{"answer":"ok"}',
  );

  const responseSync = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({
      model: 'gpt-5.6-sol',
      input: 'JSON_SCHEMA_REPLY',
      text: {
        format: {
          type: 'json_schema',
          name: 'qa_response',
          description: 'Structured QA reply',
          schema,
          strict: null,
        },
      },
    }),
  });
  assert.equal(responseSync.status, 200);
  const responseBody = (await responseSync.json()) as {
    output_text: string;
    text: { format: Record<string, unknown> };
  };
  assert.equal(responseBody.output_text, '{"answer":"ok"}');
  assert.deepEqual(responseBody.text.format, {
    type: 'json_schema',
    name: 'qa_response',
    schema,
    strict: true,
    description: 'Structured QA reply',
  });
  assert.deepEqual(runner.textCalls.at(-1)?.outputSchema, schema);

  const responseSse = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      model: 'gpt-5.6-sol',
      input: 'JSON_SCHEMA_REPLY',
      text: {
        format: {
          type: 'json_schema',
          name: 'qa_response',
          schema,
        },
      },
    }),
  });
  assert.equal(responseSse.status, 200);
  const responseEvents = parseTypedEvents(await responseSse.text());
  assert.equal(responseEvents.at(-1)?.type, 'response.completed');
  assert.deepEqual(responseEvents.at(-1)?.data.response.text.format, {
    type: 'json_schema',
    name: 'qa_response',
    schema,
    strict: true,
  });

  let deepSchema: Record<string, unknown> = { type: 'string' };
  for (let depth = 0; depth < 17; depth += 1) {
    deepSchema = { type: 'object', properties: { child: deepSchema } };
  }
  const oversizedSchema = {
    type: 'object',
    description: 'x'.repeat(70_000),
  };

  const invalidFormats: Array<{ path: string; body: Record<string, unknown>; match: RegExp }> = [
    {
      path: '/v1/chat/completions',
      body: {
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: 'Hi' }],
      },
      match: /json_object.*not supported/i,
    },
    {
      path: '/v1/chat/completions',
      body: {
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'qa', schema, strict: false },
        },
        messages: [{ role: 'user', content: 'Hi' }],
      },
      match: /strict=false is not supported/i,
    },
    {
      path: '/v1/chat/completions',
      body: {
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'qa', schema: oversizedSchema },
        },
        messages: [{ role: 'user', content: 'Hi' }],
      },
      match: /65536 byte size limit/i,
    },
    {
      path: '/v1/responses',
      body: {
        input: 'Hi',
        text: { format: { type: 'json_schema', name: 'deep', schema: deepSchema } },
      },
      match: /maximum nesting depth/i,
    },
    {
      path: '/v1/responses',
      body: {
        input: 'Hi',
        text: { format: { type: 'text', extra: true } },
      },
      match: /extra is not supported/i,
    },
    {
      path: '/v1/chat/completions',
      body: {
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'ext_ref',
            schema: {
              type: 'object',
              properties: { a: { $ref: 'https://169.254.169.254/schema.json' } },
            },
          },
        },
        messages: [{ role: 'user', content: 'Hi' }],
      },
      match: /only supports local "#" \$ref references/i,
    },
    {
      path: '/v1/responses',
      body: {
        input: 'Hi',
        text: {
          format: {
            type: 'json_schema',
            name: 'ext_dyn_ref',
            schema: { $dynamicRef: 'file:///etc/passwd' },
          },
        },
      },
      match: /only supports local "#" \$dynamicRef references/i,
    },
    {
      path: '/v1/responses',
      body: {
        input: 'Hi',
        text: {
          format: {
            type: 'json_schema',
            name: 'ext_rec_ref',
            schema: { $recursiveRef: 'https://example.com/schema.json' },
          },
        },
      },
      match: /only supports local "#" \$recursiveRef references/i,
    },
  ];
  for (const entry of invalidFormats) {
    const res = await authorizedFetch(base + entry.path, {
      method: 'POST',
      body: JSON.stringify(entry.body),
    });
    assert.equal(res.status, 400, JSON.stringify(entry.body));
    const json = (await res.json()) as { error: { message: string; code: string } };
    assert.match(json.error.message, entry.match);
    assert.equal(json.error.code, 'invalid_request_error');
  }

  // Local $ref pointers and object properties literally named "$ref" remain allowed.
  const localRefSchema = {
    type: 'object',
    properties: {
      answer: { $ref: '#/$defs/answer' },
      $ref: { type: 'string' },
    },
    $defs: { answer: { type: 'string' } },
    required: ['answer', '$ref'],
    additionalProperties: false,
  };
  const localRefRes = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'gpt-5.6-sol',
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'local_ref', schema: localRefSchema, strict: true },
      },
      messages: [{ role: 'user', content: 'JSON_SCHEMA_REPLY' }],
    }),
  });
  assert.equal(localRefRes.status, 200);
});

test('fails fast on wide json_schema, oversized model names, and huge unsupported keys', async (context) => {
  const { base } = await startFixture(context, { bodyLimitBytes: 4 * 1024 * 1024 });

  // Wide shallow schema (~1.8 MiB) must be rejected fast by the lower-bound byte guard
  const wideProperties: Record<string, unknown> = {};
  for (let index = 0; index < 150_000; index += 1) {
    wideProperties['k' + index] = {};
  }
  const widePayload = JSON.stringify({
    model: 'gpt-5.6-sol',
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'wide', schema: wideProperties },
    },
    messages: [{ role: 'user', content: 'Hi' }],
  });
  const wideStart = performance.now();
  const wideRes = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: widePayload,
  });
  const wideMs = performance.now() - wideStart;
  assert.equal(wideRes.status, 400);
  const wideJson = (await wideRes.json()) as { error: { message: string; code: string } };
  assert.match(wideJson.error.message, /65536 byte size limit/i);
  assert.equal(wideJson.error.code, 'invalid_request_error');
  assert.ok(wideMs < 1_000, 'Expected fast rejection of wide schema, took ' + wideMs + 'ms');

  // Oversized model name with repeated newlines must fail fast (no ReDoS) on Chat and /translate
  const hostileModel = 'm' + '\r\n'.repeat(20_000) + 'm';
  for (const [routePath, payload] of [
    ['/v1/chat/completions', { model: hostileModel, messages: [{ role: 'user', content: 'Hi' }] }],
    ['/translate', { model: hostileModel, text: 'Hello' }],
  ] as const) {
    const start = performance.now();
    const res = await authorizedFetch(base + routePath, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const elapsed = performance.now() - start;
    assert.equal(res.status, 400, routePath);
    const json = (await res.json()) as { error: { message: string; code: string } };
    assert.match(json.error.message, /at most 256 characters/i);
    assert.equal(json.error.code, 'invalid_request_error');
    assert.ok(elapsed < 500, 'Expected fast model rejection on ' + routePath + ', took ' + elapsed + 'ms');
  }

  // Huge unsupported JSON key with repeated newlines must be truncated and fail fast
  const hostileKey = '\r\n'.repeat(20_000) + 'extra';
  const keyStart = performance.now();
  const keyRes = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({
      input: 'Hi',
      text: { format: { type: 'text', [hostileKey]: true } },
    }),
  });
  const keyElapsed = performance.now() - keyStart;
  assert.equal(keyRes.status, 400);
  const keyJson = (await keyRes.json()) as { error: { message: string; code: string } };
  assert.match(keyJson.error.message, /\.\.\. is not supported$/);
  assert.equal(keyJson.error.code, 'invalid_request_error');
  assert.ok(keyElapsed < 500, 'Expected fast unsupported-key rejection, took ' + keyElapsed + 'ms');
});

test('accepts OpenAI null and no-op defaults, Responses temperature/top_p parity, and Koharu 0.61.2 flow', async (context) => {
  const { base } = await startFixture(context);

  const chat = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'gpt-5.6-sol',
      stream: null,
      n: null,
      tools: null,
      tool_choice: null,
      store: null,
      parallel_tool_calls: null,
      stream_options: null,
      modalities: null,
      response_format: null,
      stop: [],
      presence_penalty: 0,
      frequency_penalty: 0,
      logprobs: false,
      user: 'koharu-client',
      metadata: { app: 'koharu' },
      messages: [{ role: 'user', content: 'Hello' }],
    }),
  });
  assert.equal(chat.status, 200);

  const chatNullStop = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      stop: null,
      messages: [{ role: 'user', content: 'Hello' }],
    }),
  });
  assert.equal(chatNullStop.status, 200);

  for (const rejected of [
    { stop: ['END'] },
    { presence_penalty: 0.5 },
    { frequency_penalty: -0.5 },
    { logprobs: true },
    { user: 'u'.repeat(257) },
  ]) {
    const res = await authorizedFetch(base + '/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ ...rejected, messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(res.status, 400, JSON.stringify(rejected));
  }

  const responsesParity = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({
      model: 'gpt-5.6-sol',
      input: 'Hello',
      instructions: null,
      stream: null,
      store: null,
      background: null,
      tools: null,
      tool_choice: null,
      parallel_tool_calls: null,
      truncation: null,
      text: { format: null },
      metadata: null,
      user: 'sdk-user',
      max_output_tokens: 256,
      temperature: 0.4,
      top_p: 0.9,
    }),
  });
  assert.equal(responsesParity.status, 200);
  assert.equal(
    responsesParity.headers.get('x-codex-bridge-advisory-parameters'),
    'max_output_tokens, temperature, top_p',
  );
  const responsesJson = (await responsesParity.json()) as {
    max_output_tokens: null;
    temperature: null;
    top_p: null;
  };
  assert.equal(responsesJson.max_output_tokens, null);
  assert.equal(responsesJson.temperature, null);
  assert.equal(responsesJson.top_p, null);

  // Koharu 0.61.2 E2E: GET /v1/models followed by non-streaming Chat with max_tokens, temperature, and image
  const modelsRes = await authorizedFetch(base + '/v1/models');
  assert.equal(modelsRes.status, 200);
  const modelsJson = (await modelsRes.json()) as {
    data: Array<{ id: string; input_modalities?: string[] }>;
  };
  const visionModel = modelsJson.data.find((entry) => entry.input_modalities?.includes('image'));
  assert.ok(visionModel);
  const koharuChat = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: visionModel.id,
      max_tokens: 512,
      temperature: 0.2,
      messages: [
        { role: 'system', content: 'Translate manga bubbles.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Translate this bubble.' },
            { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
          ],
        },
      ],
    }),
  });
  assert.equal(koharuChat.status, 200);
  assert.equal(
    koharuChat.headers.get('x-codex-bridge-advisory-parameters'),
    'max_tokens, temperature',
  );
});

test('enforces route-scoped body limits, concurrent body-read cap, and JSON Content-Type', async (context) => {
  const { base, port, server } = await startFixture(context, {
    bodyLimitBytes: 2 * 1024 * 1024,
    maxConcurrentGenerations: 2,
  });

  // Wrong Content-Type -> 415
  for (const routePath of ['/translate', '/v1/chat/completions', '/v1/responses']) {
    const wrongType = await fetch(base + routePath, {
      method: 'POST',
      headers: {
        authorization: 'Bearer local-secret',
        'content-type': 'text/plain',
      },
      body: '{}',
    });
    assert.equal(wrongType.status, 415, routePath);
    const body = (await wrongType.json()) as { error: { type: string; code: string; param: null } };
    assert.equal(body.error.type, 'invalid_request_error');
    assert.equal(body.error.code, 'unsupported_media_type');
    assert.equal(body.error.param, null);
  }

  // /translate enforces 1 MiB cap even when config.bodyLimitBytes is 2 MiB
  const over1MiB = 'a'.repeat(1_048_600);
  const translateOver = await authorizedFetch(base + '/translate', {
    method: 'POST',
    body: JSON.stringify({ text: over1MiB }),
  });
  assert.equal(translateOver.status, 413);

  // >1 MiB inline payload succeeds on /v1/chat/completions (padded whitespace inside valid JSON)
  const paddedVisionPayload =
    JSON.stringify({
      model: 'gpt-5.6-sol',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Hi' },
            { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
          ],
        },
      ],
    }) + ' '.repeat(1_100_000);
  assert.ok(Buffer.byteLength(paddedVisionPayload) > 1_048_576);
  const chatLarge = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: paddedVisionPayload,
  });
  assert.equal(chatLarge.status, 200);

  // Concurrent body-read cap: maxConcurrentGenerations=2 -> maxConcurrentBodyReads=4
  const openRequests = await openSaturatedBodyReads(server, port, '/v1/chat/completions', 4);

  try {
    const fifthChat = await authorizedFetch(base + '/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Busy' }] }),
    });
    assert.equal(fifthChat.status, 429);
    const fifthBody = (await fifthChat.json()) as { error: { code: string } };
    assert.equal(fifthBody.error.code, 'rate_limit_exceeded');

    // /translate must NOT be blocked by Chat/Responses concurrent body-read cap
    const translateWhileBusy = await authorizedFetch(base + '/translate', {
      method: 'POST',
      body: JSON.stringify({ text: 'Still works' }),
    });
    assert.equal(translateWhileBusy.status, 200);
  } finally {
    for (const req of openRequests) {
      req.destroy();
    }
  }

  // /translate enforces its own concurrent body-read cap without blocking Chat/Responses
  const openTranslateRequests = await openSaturatedBodyReads(server, port, '/translate', 4);

  try {
    const fifthTranslate = await authorizedFetch(base + '/translate', {
      method: 'POST',
      body: JSON.stringify({ text: 'Busy translate' }),
    });
    assert.equal(fifthTranslate.status, 429);
    const fifthTranslateBody = (await fifthTranslate.json()) as { error: { code: string } };
    assert.equal(fifthTranslateBody.error.code, 'rate_limit_exceeded');

    // Chat/Responses must NOT be blocked by /translate concurrent body-read cap
    const chatWhileTranslateBusy = await authorizedFetch(base + '/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Still works' }] }),
    });
    assert.equal(chatWhileTranslateBusy.status, 200);
  } finally {
    for (const req of openTranslateRequests) {
      req.destroy();
    }
  }
});

test('maps moderation to content_filter on sync and streaming Chat completions', async (context) => {
  const { base } = await startFixture(context);

  const sync = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'MODERATED' }],
    }),
  });
  assert.equal(sync.status, 200);
  const syncJson = (await sync.json()) as {
    choices: Array<{ finish_reason: string; message: { content: string } }>;
  };
  assert.equal(syncJson.choices[0]?.finish_reason, 'content_filter');
  assert.equal(syncJson.choices[0]?.message.content, 'Filtered');

  const sse = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      messages: [{ role: 'user', content: 'MODERATED' }],
    }),
  });
  assert.equal(sse.status, 200);
  const frames = parseDataFrames(await sse.text());
  assert.equal(frames.at(-1), '[DONE]');
  const chunks = frames.slice(0, -1).map((frame) => JSON.parse(frame));
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'content_filter');
});

test('classifies typed Codex and ImageInput errors and returns 404 model_not_found on GET /v1/models/{unknown}', async (context) => {
  const { base, runner } = await startFixture(context);

  const knownModel = await authorizedFetch(base + '/v1/models/gpt-5.6-sol');
  assert.equal(knownModel.status, 200);

  const unknownModel = await authorizedFetch(base + '/v1/models/gpt-5.5-codex');
  assert.equal(unknownModel.status, 404);
  const unknownJson = (await unknownModel.json()) as {
    error: { type: string; param: null; code: string };
  };
  assert.equal(unknownJson.error.type, 'invalid_request_error');
  assert.equal(unknownJson.error.param, null);
  assert.equal(unknownJson.error.code, 'model_not_found');

  const invalidModelSyntax = await authorizedFetch(base + '/v1/models/bad%2Fid');
  assert.equal(invalidModelSyntax.status, 400);

  const errorCases: Array<{
    error: Error;
    status: number;
    type: string;
    code: string;
  }> = [
    {
      error: new CodexContextLengthError('Context window exceeded'),
      status: 400,
      type: 'invalid_request_error',
      code: 'context_length_exceeded',
    },
    {
      error: new CodexPolicyError('Content filtered'),
      status: 400,
      type: 'invalid_request_error',
      code: 'content_filter',
    },
    {
      error: new CodexRateLimitError('Rate limited'),
      status: 429,
      type: 'codex_bridge_error',
      code: 'rate_limit_exceeded',
    },
    {
      error: new GenerationQueueFullError(),
      status: 429,
      type: 'codex_bridge_error',
      code: 'rate_limit_exceeded',
    },
    {
      error: new TranslationQueueFullError(),
      status: 429,
      type: 'codex_bridge_error',
      code: 'rate_limit_exceeded',
    },
    {
      error: new CodexAuthenticationError('Not logged in'),
      status: 503,
      type: 'codex_bridge_error',
      code: 'service_unavailable',
    },
    {
      error: new ModelUnavailableError('No model'),
      status: 503,
      type: 'codex_bridge_error',
      code: 'service_unavailable',
    },
    {
      error: new CodexUpstreamError('Bad gateway', 502),
      status: 502,
      type: 'codex_bridge_error',
      code: 'upstream_error',
    },
    {
      error: new CodexUpstreamError('Upstream unavailable', 503),
      status: 503,
      type: 'codex_bridge_error',
      code: 'upstream_error',
    },
    {
      error: new CodexTurnTimeoutError('Turn timed out'),
      status: 504,
      type: 'codex_bridge_error',
      code: 'timeout',
    },
    {
      error: new CodexRequestTimeoutError('turn/start'),
      status: 504,
      type: 'codex_bridge_error',
      code: 'timeout',
    },
    {
      error: new CodexCancelledError('Cancelled'),
      status: 499,
      type: 'codex_bridge_error',
      code: 'request_cancelled',
    },
    {
      error: new CodexProtocolError('Protocol error', 'generation'),
      status: 502,
      type: 'codex_bridge_error',
      code: 'protocol_error',
    },
    {
      error: new ImageInputError('Image too large', 'image_too_large', 413),
      status: 413,
      type: 'invalid_request_error',
      code: 'image_too_large',
    },
    {
      error: new ImageInputError('Image download failed', 'download_failed', 502),
      status: 502,
      type: 'codex_bridge_error',
      code: 'download_failed',
    },
    {
      error: new ImageInputError('Image fetch timed out', 'timeout', 504),
      status: 504,
      type: 'codex_bridge_error',
      code: 'timeout',
    },
  ];

  for (const testCase of errorCases) {
    runner.customRunTextError = testCase.error;
    const res = await authorizedFetch(base + '/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'CUSTOM_PRE_READY_ERROR' }],
      }),
    });
    assert.equal(res.status, testCase.status, testCase.code);
    const json = (await res.json()) as {
      error: { type: string; param: null; code: string };
    };
    assert.equal(json.error.type, testCase.type, testCase.code);
    assert.equal(json.error.param, null, testCase.code);
    assert.equal(json.error.code, testCase.code, testCase.code);
  }

  runner.customRunTextError = new CodexContextLengthError('Too long');
  const streamErr = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      messages: [{ role: 'user', content: 'CUSTOM_STREAM_ERROR' }],
    }),
  });
  const streamFrames = parseDataFrames(await streamErr.text());
  const errPayload = JSON.parse(streamFrames.at(-1) ?? '{}') as {
    error?: { code?: string; param?: null; type?: string };
  };
  assert.equal(errPayload.error?.code, 'context_length_exceeded');
  assert.equal(errPayload.error?.param, null);
  assert.equal(errPayload.error?.type, 'invalid_request_error');
  runner.customRunTextError = null;
});

test('joins multiple final_answer items consistently across Chat and Responses sync and SSE', async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-multi-final-'));
  const config = testConfig(directory);
  const client = new CodexAppServerClient(config, () => undefined);
  const solModel = HTTP_MODELS[0]!;
  client.listModels = async () => [structuredClone(solModel)];
  client.resolveModel = async () => structuredClone(solModel);

  let threadCounter = 0;
  const harness = client as unknown as {
    request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
    handleNotification(method: string, params: Record<string, unknown>): void;
  };
  harness.request = async (method, params) => {
    if (method === 'thread/start') {
      threadCounter += 1;
      return { thread: { id: 'thread-mf-' + threadCounter }, instructionSources: [] };
    }
    if (method === 'turn/start') {
      const threadId = String(params.threadId);
      const turnId = 'turn-mf-' + threadCounter;
      queueMicrotask(() => {
        harness.handleNotification('item/started', {
          threadId,
          turnId,
          item: { type: 'agentMessage', id: 'f1', phase: 'final_answer' },
        });
        harness.handleNotification('item/agentMessage/delta', {
          threadId,
          turnId,
          itemId: 'f1',
          delta: 'Hello ',
        });
        harness.handleNotification('item/completed', {
          threadId,
          turnId,
          item: { type: 'agentMessage', id: 'f1', phase: 'final_answer', text: 'Hello ' },
        });
        harness.handleNotification('item/started', {
          threadId,
          turnId,
          item: { type: 'agentMessage', id: 'f2', phase: 'final_answer' },
        });
        harness.handleNotification('item/agentMessage/delta', {
          threadId,
          turnId,
          itemId: 'f2',
          delta: 'world',
        });
        harness.handleNotification('item/completed', {
          threadId,
          turnId,
          item: { type: 'agentMessage', id: 'f2', phase: 'final_answer', text: 'world' },
        });
        harness.handleNotification('turn/completed', {
          threadId,
          turn: {
            id: turnId,
            status: 'completed',
            items: [
              { type: 'agentMessage', id: 'f1', phase: 'final_answer', text: 'Hello ' },
              { type: 'agentMessage', id: 'f2', phase: 'final_answer', text: 'world' },
            ],
          },
        });
      });
      return { turn: { id: turnId } };
    }
    return {};
  };

  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const translations = new TranslationService(config, client, cache);
  const generations = new GenerationService(config, client, new SafeImageInputResolver());
  const server = createHttpServer(
    config,
    'local-secret',
    { async getStatus() { return { ready: true, authMode: 'chatgpt', planType: 'test' }; } },
    translations,
    generations,
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
    await rm(directory, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

  const chatSync = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'gpt-5.6-sol', messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(chatSync.status, 200);
  const chatSyncJson = (await chatSync.json()) as {
    choices: Array<{ message: { content: string } }>;
  };
  assert.equal(chatSyncJson.choices[0]?.message.content, 'Hello world');

  const chatSse = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      stream: true,
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: 'Hi' }],
    }),
  });
  assert.equal(chatSse.status, 200);
  const chatFrames = parseDataFrames(await chatSse.text());
  assert.equal(chatFrames.at(-1), '[DONE]');
  const chatChunks = chatFrames.slice(0, -1).map((frame) => JSON.parse(frame));
  assert.equal(
    chatChunks.slice(1, -1).map((chunk) => chunk.choices[0].delta.content ?? '').join(''),
    'Hello world',
  );
  assert.equal(chatChunks.at(-1).choices[0].finish_reason, 'stop');

  const respSync = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'Hi' }),
  });
  assert.equal(respSync.status, 200);
  const respSyncJson = (await respSync.json()) as { output_text: string };
  assert.equal(respSyncJson.output_text, 'Hello world');

  const respSse = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({ stream: true, model: 'gpt-5.6-sol', input: 'Hi' }),
  });
  assert.equal(respSse.status, 200);
  const respEvents = parseTypedEvents(await respSse.text());
  assert.equal(respEvents.at(-1)?.type, 'response.completed');
  assert.equal(respEvents.at(-1)?.data.response.output_text, 'Hello world');
  assert.equal(
    respEvents
      .filter((entry) => entry.type === 'response.output_text.delta')
      .map((entry) => entry.data.delta)
      .join(''),
    'Hello world',
  );
});

test('returns Connection: close on 413 and 408 without draining stalled 408 bodies', async (context) => {
  const { port, server } = await startFixture(context, {
    bodyLimitBytes: 128,
    requestTimeoutMs: 60,
  });

  const oversized = await rawHttpRequest(port, {
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      host: '127.0.0.1:' + port,
      authorization: 'Bearer local-secret',
      'content-type': 'application/json',
      'transfer-encoding': 'chunked',
    },
    chunks: Array.from({ length: 10 }, () => Buffer.from('a'.repeat(32))),
  });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.headers.connection, 'close');

  let resumeCallsAfterReadStart = 0;
  server.once('request', (req) => {
    const originalResume = req.resume.bind(req);
    req.resume = () => {
      resumeCallsAfterReadStart += 1;
      return originalResume();
    };
  });

  const timedOut = await new Promise<{
    status: number;
    headers: http.IncomingHttpHeaders;
    body: string;
  }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          host: '127.0.0.1:' + port,
          authorization: 'Bearer local-secret',
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
        },
        timeout: 5_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', () => undefined);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Client timed out waiting for 408'));
    });
    req.write('{');
  });

  assert.equal(timedOut.status, 408);
  assert.equal(timedOut.headers.connection, 'close');
  assert.equal(
    (JSON.parse(timedOut.body) as { error: { code: string } }).error.code,
    'request_timeout',
  );
  assert.equal(resumeCallsAfterReadStart, 0);
});

test('releases activeBodyReads immediately when clients close prematurely mid-body', async (context) => {
  const { base, port, server } = await startFixture(context, {
    maxConcurrentGenerations: 2,
    requestTimeoutMs: 10_000,
  });

  const openRequests = await openSaturatedBodyReads(server, port, '/v1/chat/completions', 4);

  const saturated = await authorizedFetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Busy' }] }),
  });
  assert.equal(saturated.status, 429);

  for (const req of openRequests) {
    req.destroy();
  }

  const start = performance.now();
  let recovered: Response | undefined;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const res = await authorizedFetch(base + '/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Recovered' }] }),
    });
    if (res.status === 200) {
      recovered = res;
      break;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  const elapsed = performance.now() - start;
  assert.ok(recovered, 'Expected activeBodyReads to recover immediately after premature close');
  assert.ok(elapsed < 1_000, 'Expected fast recovery without body timeout hang, took ' + elapsed + 'ms');
});

test('accepts Responses text.verbosity=null and rejects non-null text.verbosity', async (context) => {
  const { base } = await startFixture(context);

  const nullVerbosity = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({
      input: 'Hello',
      text: { format: { type: 'text' }, verbosity: null },
    }),
  });
  assert.equal(nullVerbosity.status, 200);

  const highVerbosity = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({
      input: 'Hello',
      text: { format: { type: 'text' }, verbosity: 'high' },
    }),
  });
  assert.equal(highVerbosity.status, 400);
  const errorJson = (await highVerbosity.json()) as {
    error: { message: string; code: string; type: string };
  };
  assert.equal(errorJson.error.type, 'invalid_request_error');
  assert.equal(errorJson.error.code, 'invalid_request_error');
  assert.match(errorJson.error.message, /text\.verbosity is not supported/i);
});

test('truncates oversized model IDs in GET /v1/models/{id} 404 errors', async (context) => {
  const { base } = await startFixture(context);
  const hugeId = 'x'.repeat(2_000);
  const res = await authorizedFetch(base + '/v1/models/' + hugeId);
  assert.equal(res.status, 404);
  const json = (await res.json()) as {
    error: { message: string; type: string; param: null; code: string };
  };
  assert.equal(json.error.type, 'invalid_request_error');
  assert.equal(json.error.param, null);
  assert.equal(json.error.code, 'model_not_found');
  assert.ok(json.error.message.includes('x'.repeat(61) + '...'));
  assert.ok(json.error.message.length < 300);
});

test('omits X-Codex-Bridge-* headers on pre-SSE 429 and 503 error responses', async (context) => {
  const { base, runner } = await startFixture(context);

  const errorCases = [
    { error: new GenerationQueueFullError(), expectedStatus: 429 },
    { error: new CodexAuthenticationError('Not logged in'), expectedStatus: 503 },
  ];

  for (const { error, expectedStatus } of errorCases) {
    runner.customRunTextError = error;
    for (const stream of [false, true]) {
      const chatRes = await authorizedFetch(base + '/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          stream,
          model: 'gpt-5.6-sol',
          max_tokens: 128,
          temperature: 0.5,
          thinking: { type: 'disabled' },
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'CUSTOM_PRE_READY_ERROR' },
                { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL, detail: 'low' } },
              ],
            },
          ],
        }),
      });
      assert.equal(chatRes.status, expectedStatus);
      assert.equal(chatRes.headers.get('x-codex-bridge-advisory-parameters'), null);
      assert.equal(chatRes.headers.get('x-codex-bridge-reasoning-effort'), null);
      assert.equal(chatRes.headers.get('x-codex-bridge-reasoning-fallback'), null);
      assert.equal(chatRes.headers.get('x-codex-bridge-image-detail-fallback'), null);

      const respRes = await authorizedFetch(base + '/v1/responses', {
        method: 'POST',
        body: JSON.stringify({
          stream,
          model: 'gpt-5.6-sol',
          max_output_tokens: 128,
          reasoning: { effort: 'high' },
          input: [
            {
              role: 'user',
              content: [
                { type: 'input_text', text: 'CUSTOM_PRE_READY_ERROR' },
                { type: 'input_image', image_url: TINY_PNG_DATA_URL, detail: 'low' },
              ],
            },
          ],
        }),
      });
      assert.equal(respRes.status, expectedStatus);
      assert.equal(respRes.headers.get('x-codex-bridge-advisory-parameters'), null);
      assert.equal(respRes.headers.get('x-codex-bridge-reasoning-effort'), null);
      assert.equal(respRes.headers.get('x-codex-bridge-reasoning-fallback'), null);
      assert.equal(respRes.headers.get('x-codex-bridge-image-detail-fallback'), null);
    }
  }
  runner.customRunTextError = null;
});

test('maps typed errors with sendError parity on Chat and Responses SSE', async (context) => {
  const { base, runner } = await startFixture(context);
  const cases: Array<{ error: Error; code: string; nonStreamStatus: number }> = [
    {
      error: new CodexAuthenticationError('Not authenticated'),
      code: 'service_unavailable',
      nonStreamStatus: 503,
    },
    {
      error: new ModelUnavailableError('No model available'),
      code: 'service_unavailable',
      nonStreamStatus: 503,
    },
    {
      error: new CodexProtocolError('Bad protocol payload', 'generation'),
      code: 'protocol_error',
      nonStreamStatus: 502,
    },
    {
      error: new CodexProtocolError('Unauthorized protocol payload', 'generation'),
      code: 'protocol_error',
      nonStreamStatus: 502,
    },
    {
      error: new CodexProtocolError('Protocol timed out', 'generation'),
      code: 'protocol_error',
      nonStreamStatus: 502,
    },
    {
      error: new CodexUpstreamError('Upstream timed out', 502),
      code: 'upstream_error',
      nonStreamStatus: 502,
    },
    {
      error: new CodexCancelledError('Codex turn interrupted'),
      code: 'request_cancelled',
      nonStreamStatus: 499,
    },
  ];

  for (const entry of cases) {
    runner.customRunTextError = entry.error;

    const nonStreamRes = await authorizedFetch(base + '/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        stream: false,
        messages: [{ role: 'user', content: 'CUSTOM_STREAM_ERROR' }],
      }),
    });
    assert.equal(nonStreamRes.status, entry.nonStreamStatus, entry.error.message);
    const nonStreamBody = (await nonStreamRes.json()) as {
      error?: { code?: string; param?: null; type?: string };
    };
    assert.equal(nonStreamBody.error?.code, entry.code, entry.error.message);

    const chatRes = await authorizedFetch(base + '/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        stream: true,
        messages: [{ role: 'user', content: 'CUSTOM_STREAM_ERROR' }],
      }),
    });
    const chatFrames = parseDataFrames(await chatRes.text());
    const chatErr = JSON.parse(chatFrames.at(-1) ?? '{}') as {
      error?: { code?: string; param?: null; type?: string };
    };
    assert.equal(chatErr.error?.code, entry.code, entry.error.message);
    assert.equal(chatErr.error?.param, null, entry.error.message);
    assert.equal(chatErr.error?.type, 'codex_bridge_error', entry.error.message);

    const respRes = await authorizedFetch(base + '/v1/responses', {
      method: 'POST',
      body: JSON.stringify({
        stream: true,
        input: 'CUSTOM_STREAM_ERROR',
      }),
    });
    const respEvents = parseTypedEvents(await respRes.text());
    assert.deepEqual(respEvents.slice(-2).map((event) => event.type), ['error', 'response.failed']);
    assert.equal(respEvents.at(-2)?.data.code, entry.code, entry.error.message);
    assert.equal(respEvents.at(-1)?.data.response.error.code, entry.code, entry.error.message);
  }
  runner.customRunTextError = null;
});

test('returns Connection: close and valid error JSON on unread POST bodies for 401, 403, 415, and saturated 429', async (context) => {
  const { port, server } = await startFixture(context, {
    maxConcurrentGenerations: 2,
    requestTimeoutMs: 10_000,
  });
  const largeChunks = Array.from({ length: 16 }, () => Buffer.from('a'.repeat(16 * 1024)));

  const cases: Array<{
    label: string;
    headers: Record<string, string>;
    expectedStatus: number;
    expectedCode: string;
  }> = [
    {
      label: '403 forbidden host',
      headers: {
        host: 'evil.com:' + port,
        authorization: 'Bearer local-secret',
        'content-type': 'application/json',
        'transfer-encoding': 'chunked',
      },
      expectedStatus: 403,
      expectedCode: 'forbidden_host',
    },
    {
      label: '401 unauthorized',
      headers: {
        host: '127.0.0.1:' + port,
        authorization: 'Bearer wrong-token',
        'content-type': 'application/json',
        'transfer-encoding': 'chunked',
      },
      expectedStatus: 401,
      expectedCode: 'invalid_api_key',
    },
    {
      label: '415 unsupported media type',
      headers: {
        host: '127.0.0.1:' + port,
        authorization: 'Bearer local-secret',
        'content-type': 'text/plain',
        'transfer-encoding': 'chunked',
      },
      expectedStatus: 415,
      expectedCode: 'unsupported_media_type',
    },
  ];

  for (const testCase of cases) {
    const res = await rawHttpRequest(port, {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: testCase.headers,
      chunks: largeChunks,
    });
    assert.equal(res.status, testCase.expectedStatus, testCase.label);
    assert.equal(res.headers.connection, 'close', testCase.label);
    const json = JSON.parse(res.body) as { error: { code: string } };
    assert.equal(json.error.code, testCase.expectedCode, testCase.label);
  }

  // Saturate activeBodyReads (maxConcurrentGenerations=2 -> maxConcurrentBodyReads=4)
  const openRequests = await openSaturatedBodyReads(server, port, '/v1/chat/completions', 4);

  try {
    const res429 = await rawHttpRequest(port, {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        host: '127.0.0.1:' + port,
        authorization: 'Bearer local-secret',
        'content-type': 'application/json',
        'transfer-encoding': 'chunked',
      },
      chunks: largeChunks,
    });
    assert.equal(res429.status, 429);
    assert.equal(res429.headers.connection, 'close');
    const json429 = JSON.parse(res429.body) as { error: { code: string } };
    assert.equal(json429.error.code, 'rate_limit_exceeded');
  } finally {
    for (const req of openRequests) {
      req.destroy();
    }
  }
});

test('shutdownServer closes idle keep-alive sockets even when stopBackend throws', async (context) => {
  const { port, server } = await startFixture(context);
  const agent = new http.Agent({ keepAlive: true });
  context.after(() => agent.destroy());

  let socketClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    socketClosed = resolve;
  });

  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/health',
        agent,
      },
      (res) => {
        res.socket?.once('close', socketClosed);
        res.resume();
        res.once('end', resolve);
      },
    );
    req.once('error', reject);
    req.end();
  });

  const stopFailure = new Error('backend stop failed');
  await assert.rejects(
    shutdownServer(
      server,
      async () => {
        throw stopFailure;
      },
      250,
    ),
    (error: unknown) => error === stopFailure,
  );
  await closedPromise;
  assert.equal(server.listening, false);
});

test('validates Responses include and stream_options compatibility rules', async (context) => {
  const { base } = await startFixture(context);

  for (const okBody of [
    { input: 'Hello', include: null },
    { input: 'Hello', include: [] },
    { input: 'Hello', stream_options: null },
  ]) {
    const res = await authorizedFetch(base + '/v1/responses', {
      method: 'POST',
      body: JSON.stringify(okBody),
    });
    assert.equal(res.status, 200, JSON.stringify(okBody));
  }

  const badInclude = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({ input: 'Hello', include: ['reasoning.encrypted_content'] }),
  });
  assert.equal(badInclude.status, 400);
  assert.match(
    ((await badInclude.json()) as { error: { message: string } }).error.message,
    /include is not supported/i,
  );

  const badStreamOptions = await authorizedFetch(base + '/v1/responses', {
    method: 'POST',
    body: JSON.stringify({ input: 'Hello', stream_options: { include_usage: true } }),
  });
  assert.equal(badStreamOptions.status, 400);
  assert.match(
    ((await badStreamOptions.json()) as { error: { message: string } }).error.message,
    /stream_options is not supported on Responses/i,
  );
});

test('destroys backpressured SSE sockets directly without buffering an extra error frame', async (context) => {
  for (const endpoint of [
    { path: '/v1/chat/completions', body: { stream: true, messages: [{ role: 'user', content: 'Hello' }] } },
    { path: '/v1/responses', body: { stream: true, input: 'Hello' } },
  ]) {
    const { base, server } = await startFixture(context);
    const writtenFrames: string[] = [];
    let destroyed = false;

    // Intercept the response object before route() runs so we can simulate
    // a stalled SSE socket buffer overflowing maxBufferedBytes on the first delta frame.
    const listeners = server.listeners('request') as Array<
      (req: http.IncomingMessage, res: http.ServerResponse) => void
    >;
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      const origWrite = res.write.bind(res);
      const origDestroy = res.destroy.bind(res);
      let sawDelta = false;
      res.write = ((chunk: unknown, ...rest: unknown[]) => {
        const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
        writtenFrames.push(text);
        if (
          !sawDelta &&
          (/"content":"[^"]/.test(text) || text.includes('response.output_text.delta'))
        ) {
          sawDelta = true;
          Object.defineProperty(res, 'writableLength', {
            configurable: true,
            get: () => 2 * 1024 * 1024,
          });
          return false;
        }
        return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof res.write;
      res.destroy = ((error?: Error) => {
        destroyed = true;
        return origDestroy(error);
      }) as typeof res.destroy;
      for (const listener of listeners) {
        listener(req, res);
      }
    });

    try {
      const response = await authorizedFetch(base + endpoint.path, {
        method: 'POST',
        body: JSON.stringify(endpoint.body),
      });
      await response.text();
    } catch {
      // Expected: server destroys the stalled socket mid-stream.
    }

    assert.equal(destroyed, true, endpoint.path + ' should destroy backpressured socket');
    assert.equal(
      writtenFrames.some((frame) => frame.includes('SSE client is too slow') || frame.includes('response.failed')),
      false,
      endpoint.path + ' must not buffer an extra error frame after backpressure',
    );
  }
});

async function startFixture(
  context: TestContext,
  options: {
    localToken?: string | null;
    bodyLimitBytes?: number;
    maxConcurrentGenerations?: number;
    requestTimeoutMs?: number;
    imageResolver?: ImageInputResolver;
    status?: {
      getStatus(): Promise<{
        ready: boolean;
        authMode: string | null;
        planType: string | null;
        error?: string;
      }>;
    };
  } = {},
): Promise<{
  base: string;
  port: number;
  runner: HttpFakeRunner;
  server: http.Server;
}> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-http-test-'));
  const config = testConfig(directory);
  if (options.bodyLimitBytes !== undefined) {
    config.bodyLimitBytes = options.bodyLimitBytes;
  }
  if (options.maxConcurrentGenerations !== undefined) {
    config.maxConcurrentGenerations = options.maxConcurrentGenerations;
  }
  if (options.requestTimeoutMs !== undefined) {
    config.requestTimeoutMs = options.requestTimeoutMs;
  }
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const runner = new HttpFakeRunner();
  const translations = new TranslationService(config, runner, cache);
  const generations = new GenerationService(
    config,
    runner,
    options.imageResolver ?? new SafeImageInputResolver(),
  );
  const status = options.status ?? {
    async getStatus() {
      return { ready: true, authMode: 'chatgpt', planType: 'test' };
    },
  };
  const localToken = options.localToken === undefined ? 'local-secret' : options.localToken;
  const server = createHttpServer(
    config,
    localToken,
    status,
    translations,
    generations,
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
    await rm(directory, { recursive: true, force: true });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    base: 'http://127.0.0.1:' + port,
    port,
    runner,
    server,
  };
}

function rawHttpRequest(
  port: number,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    chunks?: Array<string | Buffer>;
    body?: string;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    let responseReceived = false;
    let settled = false;
    const finish = (callback: () => void) => {
      if (!settled) {
        settled = true;
        callback();
      }
    };

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path ?? '/',
        headers: options.headers,
        timeout: 5_000,
      },
      (res) => {
        responseReceived = true;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          finish(() =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        });
        res.on('error', (error) => finish(() => reject(error)));
      },
    );

    req.on('timeout', () => req.destroy(new Error('HTTP test request timed out')));
    req.on('error', (error) => {
      if (!responseReceived) {
        finish(() => reject(error));
      }
    });

    if (options.chunks) {
      let index = 0;
      const writeNext = () => {
        if (responseReceived || req.destroyed || req.writableEnded) {
          return;
        }
        if (index >= options.chunks!.length) {
          req.end();
          return;
        }
        const chunk = options.chunks![index++]!;
        req.write(chunk, (error) => {
          if (!error && !responseReceived) {
            setImmediate(writeNext);
          }
        });
      };
      writeNext();
      return;
    }

    req.end(options.body);
  });
}

test('rejects invalid UTF-8 JSON bodies, non-UTF-8 charsets, and duplicate singleton headers', async (context) => {
  let runnerCalls = 0;
  const { base, port, runner } = await startFixture(context);
  const origStructured = runner.runStructured.bind(runner);
  const origText = runner.runText.bind(runner);
  runner.runStructured = async (...args) => {
    runnerCalls += 1;
    return origStructured(...args);
  };
  runner.runText = async (...args) => {
    runnerCalls += 1;
    return origText(...args);
  };

  // Invalid UTF-8 bytes must be rejected rather than silently replaced with U+FFFD.
  const invalidPayloads: Array<{ path: string; body: Buffer }> = [
    {
      path: '/translate',
      body: Buffer.concat([
        Buffer.from('{"text":"', 'utf8'),
        Buffer.from([0x80, 0xff, 0xfe]),
        Buffer.from('","source":"en","target":"ko"}', 'utf8'),
      ]),
    },
    {
      path: '/v1/chat/completions',
      body: Buffer.concat([
        Buffer.from('{"messages":[{"role":"user","content":"hi ', 'utf8'),
        Buffer.from([0xc3, 0x28]),
        Buffer.from('"}]}', 'utf8'),
      ]),
    },
    {
      path: '/v1/responses',
      body: Buffer.concat([
        Buffer.from('{"input":"caf', 'utf8'),
        Buffer.from([0xe9]),
        Buffer.from('"}', 'utf8'),
      ]),
    },
  ];
  for (const entry of invalidPayloads) {
    const res = await rawHttpRequest(port, {
      method: 'POST',
      path: entry.path,
      headers: {
        authorization: 'Bearer local-secret',
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(entry.body.length),
      },
      chunks: [entry.body],
    });
    assert.equal(res.status, 400, entry.path);
    const parsed = JSON.parse(res.body) as { error: { code: string; message: string } };
    assert.equal(parsed.error.code, 'invalid_request_error', entry.path);
    assert.match(parsed.error.message, /utf-8/i, entry.path);
  }
  assert.equal(runnerCalls, 0);

  // UTF-8 BOM remains rejected as invalid JSON per RFC 8259.
  const bomRes = await rawHttpRequest(port, {
    method: 'POST',
    path: '/translate',
    headers: {
      authorization: 'Bearer local-secret',
      'content-type': 'application/json',
    },
    chunks: [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"text":"hi"}', 'utf8')])],
  });
  assert.equal(bomRes.status, 400);
  assert.equal(runnerCalls, 0);

  // Non-UTF-8, empty, and duplicate Content-Type charset parameters -> 415.
  for (const contentType of [
    'application/json; charset=iso-8859-1',
    'application/json; charset=utf-16be',
    'application/json; charset=',
    'application/json; charset=utf-8; charset=iso-8859-1',
  ]) {
    const res = await rawHttpRequest(port, {
      method: 'POST',
      path: '/translate',
      headers: {
        authorization: 'Bearer local-secret',
        'content-type': contentType,
      },
      body: '{"text":"hi"}',
    });
    assert.equal(res.status, 415, contentType);
    const parsed = JSON.parse(res.body) as { error: { code: string } };
    assert.equal(parsed.error.code, 'unsupported_media_type', contentType);
  }

  // Valid uppercase and quoted UTF-8 charset parameters still succeed.
  for (const contentType of [
    'APPLICATION/JSON; CHARSET=UTF-8',
    'application/json; charset="utf-8"',
  ]) {
    const res = await authorizedFetch(base + '/translate', {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: JSON.stringify({ text: 'hi' }),
    });
    assert.equal(res.status, 200, contentType);
  }

  // Raw duplicate singleton headers must not be accepted via first-header-wins parsing.
  const sendRaw = (raw: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(raw);
      });
      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      socket.on('error', (error) => {
        if (chunks.length > 0) {
          resolve(Buffer.concat(chunks).toString('utf8'));
        } else {
          reject(error);
        }
      });
    });

  const dupHost = await sendRaw(
    `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.example\r\nConnection: close\r\n\r\n`,
  );
  assert.match(dupHost, /^HTTP\/1\.1 403 /);
  assert.match(dupHost, /"code":"forbidden_host"/);

  const dupAuth = await sendRaw(
    `GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer local-secret\r\nAuthorization: Bearer wrong\r\nConnection: close\r\n\r\n`,
  );
  assert.match(dupAuth, /^HTTP\/1\.1 401 /);
  assert.match(dupAuth, /"code":"invalid_api_key"/);

  const dupContentType = await sendRaw(
    `POST /translate HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer local-secret\r\nContent-Type: application/json\r\nContent-Type: text/plain\r\nContent-Length: 13\r\nConnection: close\r\n\r\n{"text":"hi"}`,
  );
  assert.match(dupContentType, /^HTTP\/1\.1 415 /);
  assert.match(dupContentType, /"code":"unsupported_media_type"/);

  const dupOrigin = await sendRaw(
    `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\nOrigin: http://localhost:${port}\r\nConnection: close\r\n\r\n`,
  );
  assert.match(dupOrigin, /^HTTP\/1\.1 403 /);
  assert.match(dupOrigin, /"code":"forbidden_origin"/);

  const dupContentLength = await sendRaw(
    `POST /translate HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer local-secret\r\nContent-Type: application/json\r\nContent-Length: 13\r\nContent-Length: 13\r\nConnection: close\r\n\r\n{"text":"hi"}`,
  );
  assert.match(dupContentLength, /^HTTP\/1\.1 400 /);
});

function authorizedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: {
      authorization: 'Bearer local-secret',
      'content-type': 'application/json',
      ...init.headers,
    },
  });
}

function parseDataFrames(value: string): string[] {
  return value
    .split(/\r?\n\r?\n/)
    .map((frame) => frame.split(/\r?\n/).find((line) => line.startsWith('data: ')))
    .filter((line): line is string => line !== undefined)
    .map((line) => line.slice('data: '.length));
}

function parseTypedEvents(value: string): Array<{ type: string; data: any }> {
  return value
    .split(/\r?\n\r?\n/)
    .filter(Boolean)
    .map((frame) => {
      const lines = frame.split(/\r?\n/);
      const type = lines.find((line) => line.startsWith('event: '))?.slice('event: '.length);
      const data = lines.find((line) => line.startsWith('data: '))?.slice('data: '.length);
      assert.ok(type);
      assert.ok(data);
      const parsed = JSON.parse(data);
      assert.equal(parsed.type, type);
      return { type, data: parsed };
    });
}

async function openSaturatedBodyReads(
  server: http.Server,
  port: number,
  targetPath: string,
  count: number,
): Promise<http.ClientRequest[]> {
  let received = 0;
  const onRequest = (req: http.IncomingMessage) => {
    if (req.url !== targetPath) {
      return;
    }
    req.once('data', () => {
      received += 1;
    });
  };
  server.on('request', onRequest);
  const openRequests: http.ClientRequest[] = [];
  try {
    const opened: Promise<void>[] = [];
    for (let index = 0; index < count; index += 1) {
      opened.push(
        new Promise<void>((resolve) => {
          const req = http.request({
            hostname: '127.0.0.1',
            port,
            method: 'POST',
            path: targetPath,
            headers: {
              host: '127.0.0.1:' + port,
              authorization: 'Bearer local-secret',
              'content-type': 'application/json',
              'transfer-encoding': 'chunked',
            },
          });
          req.on('error', () => undefined);
          req.write('{', () => resolve());
          openRequests.push(req);
        }),
      );
    }
    await Promise.all(opened);
    await eventually(() => received >= count);
    return openRequests;
  } catch (error) {
    for (const req of openRequests) {
      req.destroy();
    }
    throw error;
  } finally {
    server.off('request', onRequest);
  }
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

function model(
  id: string,
  runtimeModel: string,
  isDefault = false,
  efforts: string[] = ['low'],
  inputModalities: string[] = ['text'],
): CodexModel {
  return {
    id,
    model: runtimeModel,
    displayName: id,
    isDefault,
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })),
    inputModalities,
  };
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
    batchWindowMs: 1,
    cacheMaxEntries: 100,
    cachePersistent: true,
    defaultSource: 'auto',
    defaultTarget: 'ko',
  };
}
