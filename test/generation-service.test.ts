import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {
  StructuredRunner,
  TextRunOptions,
} from '../src/app-server-client.js';
import {
  GenerationCancelledError,
  GenerationQueueFullError,
  GenerationService,
} from '../src/generation-service.js';
import type { AppConfig } from '../src/config.js';
import {
  ImageInputError,
  SafeImageInputResolver,
  type ImageInputResolver,
  type ImageResolutionOptions,
  type ResolvedImageInput,
} from '../src/image-input.js';
import { InputError } from '../src/translation-service.js';
import type {
  CodexModel,
  CodexModelSelection,
  StructuredOutputFormat,
} from '../src/types.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TINY_PNG_DATA_URL = 'data:image/png;base64,' + TINY_PNG_BASE64;
const TINY_PNG_AS_JPEG_DATA_URL = 'data:image/jpeg;base64,' + TINY_PNG_BASE64;

const TEST_MODELS: CodexModel[] = [
  {
    id: 'gpt-5.6-sol',
    model: 'gpt-5.6-runtime-sol',
    displayName: 'GPT-5.6-Sol',
    isDefault: true,
    supportedReasoningEfforts: [
      { reasoningEffort: 'low' },
      { reasoningEffort: 'medium' },
      { reasoningEffort: 'high' },
      { reasoningEffort: 'xhigh' },
      { reasoningEffort: 'max' },
      { reasoningEffort: 'ultra' },
    ],
    inputModalities: ['text', 'image'],
  },
  {
    id: 'gpt-5.6-luna',
    model: 'gpt-5.6-runtime-luna',
    displayName: 'GPT-5.6-Luna',
    isDefault: false,
    supportedReasoningEfforts: [
      { reasoningEffort: 'low' },
      { reasoningEffort: 'medium' },
      { reasoningEffort: 'high' },
      { reasoningEffort: 'xhigh' },
      { reasoningEffort: 'max' },
    ],
    inputModalities: ['text'],
  },
];

interface TextCall {
  prompt: string;
  selection: CodexModelSelection;
  options: TextRunOptions;
}

class GenerationFakeRunner implements StructuredRunner {
  readonly resolvedModels: Array<string | undefined> = [];
  readonly textCalls: TextCall[] = [];
  runTextImpl: (
    prompt: string,
    selection: CodexModelSelection,
    options: TextRunOptions,
  ) => Promise<{ content: string; usage: null; moderated?: boolean }> = async (prompt) => ({
    content: 'G:' + prompt,
    usage: null,
  });

  async listModels(): Promise<CodexModel[]> {
    return TEST_MODELS.map(cloneModel);
  }

  async resolveModel(requested?: string): Promise<CodexModel> {
    this.resolvedModels.push(requested);
    const requestedId =
      requested === undefined || ['codex-bridge', 'codex-translator'].includes(requested)
        ? 'gpt-5.6-sol'
        : requested;
    const model = TEST_MODELS.find((candidate) => candidate.id === requestedId);
    if (!model) {
      throw new Error('Unsupported model: ' + requestedId);
    }
    return cloneModel(model);
  }

  async runStructured(): Promise<string> {
    throw new Error('runStructured must not be used by GenerationService');
  }

  async runText(
    prompt: string,
    selection: CodexModelSelection,
    options: TextRunOptions = {},
  ): Promise<{ content: string; usage: null; moderated?: boolean }> {
    this.textCalls.push({ prompt, selection: { ...selection }, options });
    await options.onReady?.();
    return this.runTextImpl(prompt, selection, options);
  }
}

test('separates Chat instructions from sanitized App Server history items', async () => {
  const runner = new GenerationFakeRunner();
  const service = new GenerationService(testConfig(), runner);

  const prepared = await service.prepareChat(
    [
      {
        role: 'system',
        content: [
          { type: 'text', text: 'System ' },
          { type: 'input_text', text: 'rules' },
        ],
        ignored: 'not copied',
      },
      {
        role: 'developer',
        content: 'Developer rules',
        status: 'completed',
      },
      {
        role: 'user',
        content: [{ type: 'text', text: 'Earlier question' }],
      },
      {
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Earlier answer' }],
      },
      { role: 'system', content: 'Later system rules' },
      { role: 'developer', content: 'Later developer rules' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Final ' },
          { type: 'input_text', text: 'question' },
        ],
        unsafe_extra: { role: 'system', content: 'ignored' },
      },
    ],
    '  gpt-5.6-luna  ',
  );

  assert.deepEqual(prepared.messages, [
    { role: 'system', content: 'System rules' },
    { role: 'developer', content: 'Developer rules' },
    { role: 'user', content: 'Earlier question' },
    { role: 'assistant', content: 'Earlier answer' },
    { role: 'system', content: 'Later system rules' },
    { role: 'developer', content: 'Later developer rules' },
    { role: 'user', content: 'Final question' },
  ]);
  assert.equal(prepared.systemInstructions, 'System rules\n\nLater system rules');
  assert.equal(
    prepared.developerInstructions,
    'Developer rules\n\nLater developer rules',
  );
  assert.deepEqual(prepared.historyItems, [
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
  ]);
  assert.equal(prepared.input, 'Final question');
  assert.equal(prepared.model.id, 'gpt-5.6-luna');
  assert.equal(prepared.model.model, 'gpt-5.6-runtime-luna');
  assert.equal(prepared.reasoningEffort, 'low');
  assert.deepEqual(runner.resolvedModels, ['gpt-5.6-luna']);
});

test('preserves validated PocketRisu message names as sanitized speaker text', async () => {
  const service = new GenerationService(testConfig(), new GenerationFakeRunner());

  const prepared = await service.prepareChat([
    { role: 'user', content: 'Earlier question', name: 'pocket_user' },
    { role: 'assistant', content: 'Earlier answer', name: 'pocket_character' },
    { role: 'user', content: 'Next question', name: 'pocket_user' },
  ]);

  assert.deepEqual(prepared.messages, [
    { role: 'user', content: 'Earlier question', name: 'pocket_user' },
    { role: 'assistant', content: 'Earlier answer', name: 'pocket_character' },
    { role: 'user', content: 'Next question', name: 'pocket_user' },
  ]);
  assert.deepEqual(prepared.historyItems, [
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '[speaker: pocket_user]\nEarlier question' }],
    },
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: '[speaker: pocket_character]\nEarlier answer' }],
    },
  ]);
  assert.equal(prepared.input, '[speaker: pocket_user]\nNext question');
});

test('rejects unsafe OpenAI message names at the compatibility boundary', async () => {
  const service = new GenerationService(testConfig(), new GenerationFakeRunner());
  const invalidNames: unknown[] = ['', 'bad name', '한글이름', 'a'.repeat(65), 42];

  for (const name of invalidNames) {
    await assert.rejects(
      service.prepareChat([{ role: 'user', content: 'Question', name }]),
      (error: unknown) =>
        error instanceof InputError && /name must contain 1-64 ASCII letters/i.test(error.message),
    );
  }
});

test('accepts PocketRisu trailing instructions after the final user message', async () => {
  const service = new GenerationService(testConfig(), new GenerationFakeRunner());

  const prepared = await service.prepareChat([
    { role: 'system', content: 'Base rules' },
    { role: 'user', content: 'Earlier question', name: 'pocket_user' },
    { role: 'assistant', content: 'Earlier answer', name: 'pocket_character' },
    { role: 'user', content: 'Latest question', name: 'pocket_user' },
    { role: 'system', content: 'Trailing generation rule one' },
    { role: 'system', content: 'Trailing generation rule two' },
  ]);

  assert.equal(prepared.input, '[speaker: pocket_user]\nLatest question');
  assert.equal(
    prepared.systemInstructions,
    'Base rules\n\nTrailing generation rule one\n\nTrailing generation rule two',
  );
  assert.deepEqual(prepared.historyItems, [
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '[speaker: pocket_user]\nEarlier question' }],
    },
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: '[speaker: pocket_character]\nEarlier answer' }],
    },
  ]);
});

test('separates Responses instructions from sanitized App Server history', async () => {
  const runner = new GenerationFakeRunner();
  const service = new GenerationService(testConfig(), runner);

  const prepared = await service.prepareResponse(
    [
      {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: 'System context' }],
        id: 'ignored-id',
      },
      {
        type: 'message',
        role: 'developer',
        content: 'Nested developer instructions',
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Previous answer' }],
        status: 'completed',
      },
      {
        type: 'message',
        role: 'system',
        content: 'Later system context',
      },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Next ' },
          { type: 'text', text: 'question' },
        ],
      },
    ],
    'Follow these developer instructions',
    'codex-bridge',
  );

  assert.deepEqual(prepared.messages, [
    { role: 'developer', content: 'Follow these developer instructions' },
    { role: 'system', content: 'System context' },
    { role: 'developer', content: 'Nested developer instructions' },
    { role: 'assistant', content: 'Previous answer' },
    { role: 'system', content: 'Later system context' },
    { role: 'user', content: 'Next question' },
  ]);
  assert.equal(prepared.systemInstructions, 'System context\n\nLater system context');
  assert.equal(
    prepared.developerInstructions,
    'Follow these developer instructions\n\nNested developer instructions',
  );
  assert.deepEqual(prepared.historyItems, [
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Previous answer' }],
    },
  ]);
  assert.equal(prepared.input, 'Next question');
  assert.equal(prepared.model.id, 'gpt-5.6-sol');

  const simple = await service.prepareResponse('Plain string input');
  assert.deepEqual(simple.messages, [{ role: 'user', content: 'Plain string input' }]);
  assert.deepEqual(simple.historyItems, []);
  assert.equal(simple.systemInstructions, undefined);
  assert.equal(simple.developerInstructions, undefined);
  assert.equal(simple.input, 'Plain string input');
});

test('requires the final Chat and Responses conversational message to be a user message', async () => {
  const service = new GenerationService(testConfig(), new GenerationFakeRunner());

  await assert.rejects(
    service.prepareChat([
      { role: 'user', content: 'Question' },
      { role: 'assistant', content: 'Answer' },
    ]),
    (error: unknown) =>
      error instanceof InputError &&
      /Assistant prefill is not supported; the final message must be a user message/i.test(
        error.message,
      ),
  );
  await assert.rejects(
    service.prepareChat([
      { role: 'user', content: 'Question' },
      { role: 'assistant', content: 'Answer' },
      { role: 'system', content: 'Trailing rules' },
    ]),
    (error: unknown) =>
      error instanceof InputError &&
      /Assistant prefill is not supported; the final message must be a user message/i.test(
        error.message,
      ),
  );
  await assert.rejects(
    service.prepareResponse([
      { type: 'message', role: 'system', content: 'Rules' },
    ]),
    (error: unknown) =>
      error instanceof InputError && /final message must be a user message/i.test(error.message),
  );
});

test('rejects unsupported content, roles, response items, instructions, and model types', async () => {
  const service = new GenerationService(testConfig(), new GenerationFakeRunner());
  const invalidChatRequests: Array<{ messages: unknown; model?: unknown }> = [
    { messages: [] },
    { messages: [{ role: 'tool', content: 'result' }] },
    { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: 'x' }] }] },
    {
      messages: [
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: TINY_PNG_DATA_URL, extra: true } }],
        },
      ],
    },
    {
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } }],
        },
        { role: 'user', content: 'Hello' },
      ],
    },
    {
      messages: [
        {
          role: 'system',
          content: [{ type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } }],
        },
        { role: 'user', content: 'Hello' },
      ],
    },
    {
      messages: [
        { role: 'assistant', content: 'Sorry', refusal: 'policy' },
        { role: 'user', content: 'Hello' },
      ],
    },
    {
      messages: [
        { role: 'assistant', content: 'Calling', tool_calls: [{ id: '1' }] },
        { role: 'user', content: 'Hello' },
      ],
    },
    { messages: [{ role: 'user', content: [] }] },
    { messages: [{ role: 'user', content: [{}] }] },
    { messages: [{ role: 'user', content: [{ type: 'text', text: 1 }] }] },
    { messages: [{ role: 'user', content: [{ type: 'input_audio', data: 'abc' }] }] },
    { messages: [{ role: 'user', content: 'Hello' }], model: 42 },
    { messages: [{ role: 'user', content: 'Hello' }], model: '   ' },
  ];

  for (const request of invalidChatRequests) {
    await assert.rejects(
      service.prepareChat(request.messages, request.model),
      (error: unknown) => error instanceof InputError,
    );
  }

  const invalidResponseRequests: Array<{
    input: unknown;
    instructions?: unknown;
    model?: unknown;
  }> = [
    { input: null },
    { input: [] },
    { input: [{ type: 'function_call', role: 'user', content: 'No tools' }] },
    {
      input: [
        { type: 'message', role: 'assistant', content: 'Calling', tool_calls: [{ id: '1' }] },
        { type: 'message', role: 'user', content: 'Hi' },
      ],
    },
    {
      input: [
        { type: 'message', role: 'assistant', content: 'Calling', function_call: { name: 'fn' } },
        { type: 'message', role: 'user', content: 'Hi' },
      ],
    },
    {
      input: [
        { type: 'message', role: 'assistant', content: 'Audio', audio: { id: 'a1' } },
        { type: 'message', role: 'user', content: 'Hi' },
      ],
    },
    {
      input: [
        { type: 'message', role: 'assistant', content: 'Sorry', refusal: 'policy' },
        { type: 'message', role: 'user', content: 'Hi' },
      ],
    },
    {
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', file_id: 'file-123' }],
        },
      ],
    },
    {
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', image_url: TINY_PNG_DATA_URL, extra: 1 }],
        },
      ],
    },
    {
      input: [
        {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_image', image_url: TINY_PNG_DATA_URL }],
        },
        { type: 'message', role: 'user', content: 'Hi' },
      ],
    },
    { input: 'Hello', instructions: ['not', 'a', 'string'] },
    { input: 'Hello', model: { id: 'gpt-5.6-sol' } },
  ];

  for (const request of invalidResponseRequests) {
    await assert.rejects(
      service.prepareResponse(request.input, request.instructions, request.model),
      (error: unknown) => error instanceof InputError,
    );
  }
});

test('passes selected public/runtime model, actual history, and live deltas to runText', async () => {
  const runner = new GenerationFakeRunner();
  const service = new GenerationService(testConfig(), runner);
  const firstDelta = deferred<void>();
  const release = deferred<void>();
  runner.runTextImpl = async (_prompt, _selection, options) => {
    options.onDelta?.('첫');
    firstDelta.resolve();
    await release.promise;
    options.onDelta?.('째');
    return { content: '첫째', usage: null };
  };
  const prepared = await service.prepareChat(
    [
      { role: 'system', content: 'Be concise' },
      { role: 'developer', content: 'Keep the requested format' },
      { role: 'assistant', content: 'Previous answer' },
      { role: 'user', content: 'Continue' },
    ],
    'gpt-5.6-luna',
    { effort: 'high' },
  );
  const deltas: string[] = [];
  let completed = false;
  const resultPromise = service
    .generate(prepared, {
      developerInstructions: 'Caller override must be ignored',
      onDelta: (delta) => deltas.push(delta),
      systemInstructions: 'Caller override must be ignored',
    })
    .finally(() => {
      completed = true;
    });

  await firstDelta.promise;
  assert.deepEqual(deltas, ['첫']);
  assert.equal(completed, false, 'the first delta must be observable before completion');
  assert.equal(runner.textCalls.length, 1);
  assert.equal(runner.textCalls[0]?.prompt, 'Continue');
  assert.deepEqual(runner.textCalls[0]?.selection, {
    id: 'gpt-5.6-luna',
    model: 'gpt-5.6-runtime-luna',
  });
  assert.deepEqual(runner.textCalls[0]?.options.historyItems, prepared.historyItems);
  assert.equal(runner.textCalls[0]?.options.systemInstructions, 'Be concise');
  assert.equal(
    runner.textCalls[0]?.options.developerInstructions,
    'Keep the requested format',
  );
  assert.equal(prepared.reasoningEffort, 'high');
  assert.equal(runner.textCalls[0]?.options.reasoningEffort, 'high');

  release.resolve();
  assert.deepEqual(await resultPromise, {
    content: '첫째',
    model: 'gpt-5.6-luna',
    usage: null,
  });
  assert.deepEqual(deltas, ['첫', '째']);
});

test('normalizes Luna reasoning aliases, applies disabled fallback, and rejects unsupported effort', async () => {
  const runner = new GenerationFakeRunner();
  const service = new GenerationService(testConfig(), runner);
  const messages = [{ role: 'user', content: 'Hello' }];

  const alias = await service.prepareChat(messages, 'gpt-5.6-luna', {
    effort: 'xhign',
    thinking: 'enabled',
  });
  assert.equal(alias.reasoningEffort, 'xhigh');
  assert.equal(alias.reasoningFallback, undefined);
  await service.generate(alias);
  assert.equal(runner.textCalls.at(-1)?.options.reasoningEffort, 'xhigh');

  const disabled = await service.prepareChat(messages, 'gpt-5.6-luna', {
    effort: 'high',
    thinking: 'disabled',
  });
  assert.equal(disabled.reasoningEffort, 'low');
  assert.equal(disabled.reasoningFallback, 'thinking.disabled:none->low');
  await service.generate(disabled);
  assert.equal(runner.textCalls.at(-1)?.options.reasoningEffort, 'low');

  const configFallback = await new GenerationService(
    testConfig({ reasoningEffort: 'none' }),
    runner,
  ).prepareResponse('Hello', undefined, 'gpt-5.6-luna');
  assert.equal(configFallback.reasoningEffort, 'low');
  assert.equal(configFallback.reasoningFallback, 'none->low');

  await assert.rejects(
    service.prepareChat(messages, 'gpt-5.6-luna', { effort: 'ultra' }),
    (error: unknown) =>
      error instanceof InputError && /ultra.*gpt-5\.6-luna.*supported/i.test(error.message),
  );
  await assert.rejects(
    service.prepareChat(messages, 'gpt-5.6-luna', { effort: 'none' }),
    (error: unknown) =>
      error instanceof InputError && /none.*gpt-5\.6-luna.*supported/i.test(error.message),
  );
  await assert.rejects(
    service.prepareChat(messages, 'gpt-5.6-luna', {
      effort: 'none',
      thinking: 'enabled',
    }),
    (error: unknown) => error instanceof InputError && /cannot be combined/i.test(error.message),
  );
});

test('bounds concurrent generations and starts queued work as slots are released', async () => {
  const runner = new GenerationFakeRunner();
  const service = new GenerationService(
    testConfig({ maxConcurrentGenerations: 2 }),
    runner,
  );
  const release = deferred<void>();
  let active = 0;
  let maximumActive = 0;
  let started = 0;
  runner.runTextImpl = async (prompt) => {
    started += 1;
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await release.promise;
    active -= 1;
    return { content: 'G:' + prompt, usage: null };
  };
  const prepared = await service.prepareChat([{ role: 'user', content: 'Hello' }]);

  const generations = Array.from({ length: 5 }, () => service.generate(prepared));
  await eventually(() => started === 2);
  assert.equal(started, 2, 'only the configured number may enter runText before release');
  assert.equal(maximumActive, 2);

  release.resolve();
  const results = await Promise.all(generations);
  assert.equal(started, 5);
  assert.equal(maximumActive, 2);
  assert.ok(results.every((result) => result.content === 'G:Hello'));
});

test('rejects generation queue overflow before marking a request ready', async () => {
  const runner = new GenerationFakeRunner();
  const service = new GenerationService(
    testConfig({ maxConcurrentGenerations: 1 }),
    runner,
  );
  const release = deferred<void>();
  runner.runTextImpl = async (prompt) => {
    await release.promise;
    return { content: 'G:' + prompt, usage: null };
  };
  const prepared = await service.prepareChat([{ role: 'user', content: 'Hello' }]);
  const active = service.generate(prepared);
  await eventually(() => runner.textCalls.length === 1);
  const queued = Array.from({ length: 64 }, () => service.generate(prepared));
  let ready = false;
  await assert.rejects(
    service.generate(prepared, { onReady: () => { ready = true; } }),
    (error: unknown) => error instanceof GenerationQueueFullError && /queue is full/i.test(error.message),
  );
  assert.equal(ready, false);
  release.resolve();
  await Promise.all([active, ...queued]);
});

test('resolves Chat and Responses vision inputs, canonicalizes PNG-as-JPEG, maps detail, and preserves history images', async () => {
  const runner = new GenerationFakeRunner();
  const realResolver = new SafeImageInputResolver();
  const resolveCalls: Array<{ reference: string; maxBytes: number }> = [];
  const fakeResolver: ImageInputResolver = {
    async resolve(reference: string, options: ImageResolutionOptions): Promise<ResolvedImageInput> {
      resolveCalls.push({ reference, maxBytes: options.maxBytes });
      if (reference.startsWith('data:')) {
        return realResolver.resolve(reference, options);
      }
      return {
        dataUrl: TINY_PNG_DATA_URL,
        byteLength: 1_024,
      };
    },
  };
  const service = new GenerationService(testConfig(), runner, fakeResolver);

  const chatPrepared = await service.prepareChat(
    [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Earlier screenshot' },
          {
            type: 'image_url',
            image_url: { url: TINY_PNG_AS_JPEG_DATA_URL, detail: 'low' },
          },
        ],
      },
      {
        role: 'assistant',
        content: 'I see a screenshot.',
        refusal: null,
        annotations: [],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Compare with ' },
          {
            type: 'image_url',
            image_url: { url: 'https://cdn.example/frame.png', detail: 'auto' },
          },
          { type: 'text', text: ' and same URL again' },
          {
            type: 'image_url',
            image_url: { url: 'https://cdn.example/frame.png', detail: 'high' },
          },
        ],
      },
    ],
    'gpt-5.6-sol',
  );

  assert.equal(chatPrepared.imageDetailFallback, 'low->high');
  assert.equal(resolveCalls.length, 2, 'identical URLs within one request must resolve once');
  assert.deepEqual(chatPrepared.historyItems, [
    {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'Earlier screenshot' },
        { type: 'input_image', image_url: TINY_PNG_DATA_URL, detail: 'high' },
      ],
    },
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'I see a screenshot.' }],
    },
  ]);
  assert.equal(chatPrepared.input, 'Compare with  and same URL again');
  assert.deepEqual(chatPrepared.inputItems, [
    { type: 'text', text: 'Compare with ' },
    { type: 'image', url: TINY_PNG_DATA_URL, detail: 'original' },
    { type: 'text', text: ' and same URL again' },
    { type: 'image', url: TINY_PNG_DATA_URL, detail: 'high' },
  ]);

  const responsePrepared = await service.prepareResponse(
    [
      {
        type: 'message',
        id: 'msg_prev',
        status: 'completed',
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text: 'Echoed assistant response',
            annotations: [{ type: 'url_citation' }],
            logprobs: [{ token: 'Echoed' }],
          },
        ],
      },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_image', image_url: TINY_PNG_DATA_URL, file_id: null, detail: null },
          { type: 'input_text', text: 'Describe this' },
        ],
      },
    ],
    null,
    'gpt-5.6-sol',
  );

  assert.equal(responsePrepared.imageDetailFallback, undefined);
  assert.deepEqual(responsePrepared.historyItems, [
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Echoed assistant response' }],
    },
  ]);
  assert.deepEqual(responsePrepared.inputItems, [
    { type: 'image', url: TINY_PNG_DATA_URL, detail: 'original' },
    { type: 'text', text: 'Describe this' },
  ]);
  assert.equal(responsePrepared.input, 'Describe this');
});

test('preserves PocketRisu speaker names on multimodal user messages and trailing instructions', async () => {
  const service = new GenerationService(
    testConfig(),
    new GenerationFakeRunner(),
    new SafeImageInputResolver(),
  );

  const textAndImage = await service.prepareChat(
    [
      {
        role: 'user',
        name: 'pocket_user',
        content: [
          { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
          { type: 'text', text: 'Look at this' },
        ],
      },
      { role: 'system', content: 'Trailing system rule' },
      { role: 'developer', content: 'Trailing developer rule' },
    ],
    'gpt-5.6-sol',
  );
  assert.deepEqual(textAndImage.inputItems, [
    { type: 'image', url: TINY_PNG_DATA_URL, detail: 'original' },
    { type: 'text', text: '[speaker: pocket_user]\nLook at this' },
  ]);
  assert.equal(textAndImage.input, '[speaker: pocket_user]\nLook at this');
  assert.equal(textAndImage.systemInstructions, 'Trailing system rule');
  assert.equal(textAndImage.developerInstructions, 'Trailing developer rule');

  const imageOnly = await service.prepareChat(
    [
      {
        role: 'user',
        name: 'pocket_user',
        content: [{ type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } }],
      },
    ],
    'gpt-5.6-sol',
  );
  assert.deepEqual(imageOnly.inputItems, [
    { type: 'text', text: '[speaker: pocket_user]\n' },
    { type: 'image', url: TINY_PNG_DATA_URL, detail: 'original' },
  ]);
  assert.equal(imageOnly.input, '[speaker: pocket_user]\n');
});

test('enforces text-only model capability, 8-image count, 8-MiB total budget, and excludes base64 from text budget', async () => {
  let resolverCalls = 0;
  const fakeResolver: ImageInputResolver = {
    async resolve(reference: string): Promise<ResolvedImageInput> {
      resolverCalls += 1;
      if (reference.includes('big')) {
        return { dataUrl: TINY_PNG_DATA_URL, byteLength: 5 * 1024 * 1024 };
      }
      return { dataUrl: TINY_PNG_DATA_URL, byteLength: 100 };
    },
  };
  const service = new GenerationService(
    testConfig({ maxTextChars: 20 }),
    new GenerationFakeRunner(),
    fakeResolver,
  );

  await assert.rejects(
    service.prepareChat(
      [{ role: 'user', content: [{ type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } }] }],
      'gpt-5.6-luna',
    ),
    (error: unknown) => error instanceof InputError && /does not support image input/i.test(error.message),
  );
  assert.equal(resolverCalls, 0, 'text-only models must fail before resolving images');

  const nineImages = Array.from({ length: 9 }, (_, index) => ({
    type: 'image_url',
    image_url: { url: 'https://cdn.example/' + index + '.png' },
  }));
  await assert.rejects(
    service.prepareChat([{ role: 'user', content: nineImages }], 'gpt-5.6-sol'),
    (error: unknown) => error instanceof InputError && /at most 8 images/i.test(error.message),
  );
  assert.equal(resolverCalls, 0);

  await assert.rejects(
    service.prepareChat(
      [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: 'https://cdn.example/big.png' } },
            { type: 'image_url', image_url: { url: 'https://cdn.example/big.png' } },
          ],
        },
      ],
      'gpt-5.6-sol',
    ),
    (error: unknown) =>
      error instanceof ImageInputError &&
      error.code === 'image_too_large' &&
      error.statusCode === 413 &&
      /byte limit/i.test(error.message),
  );
  assert.equal(resolverCalls, 1, 'duplicate URL must resolve once while counting both occurrences toward 8 MiB');

  const prepared = await service.prepareChat(
    [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'short text' },
          { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
        ],
      },
    ],
    'gpt-5.6-sol',
  );
  assert.equal(prepared.input, 'short text');
});

test('passes outputSchema and propagates moderated flag and abort cancellation', async () => {
  const runner = new GenerationFakeRunner();
  runner.runTextImpl = async () => ({
    content: '{"ok":true}',
    usage: null,
    moderated: true,
  });
  const service = new GenerationService(testConfig(), runner);
  const schema = {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
    additionalProperties: false,
  };
  const responseFormat: StructuredOutputFormat = {
    type: 'json_schema',
    name: 'result_schema',
    schema,
    strict: true,
  };

  const prepared = await service.prepareChat(
    [{ role: 'user', content: 'Return JSON' }],
    'gpt-5.6-sol',
    {},
    { responseFormat },
  );
  assert.deepEqual(prepared.outputSchema, schema);
  assert.deepEqual(prepared.responseFormat, responseFormat);

  const result = await service.generate(prepared);
  assert.deepEqual(runner.textCalls.at(-1)?.options.outputSchema, schema);
  assert.equal(result.moderated, true);

  const abortedController = new AbortController();
  abortedController.abort();
  await assert.rejects(
    service.prepareChat([{ role: 'user', content: 'Hi' }], 'gpt-5.6-sol', {}, abortedController.signal),
    (error: unknown) => error instanceof GenerationCancelledError && /cancelled/i.test(error.message),
  );
  await assert.rejects(
    service.generate(prepared, { signal: abortedController.signal }),
    (error: unknown) => error instanceof GenerationCancelledError && /cancelled/i.test(error.message),
  );
});

function cloneModel(model: CodexModel): CodexModel {
  return {
    ...model,
    supportedReasoningEfforts: model.supportedReasoningEfforts.map((effort) => ({ ...effort })),
    inputModalities: model.inputModalities ? [...model.inputModalities] : undefined,
  };
}

function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const directory = path.join(os.tmpdir(), 'codex-bridge-generation-test');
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
    maxConcurrentGenerations: 4,
    batchWindowMs: 1,
    cacheMaxEntries: 100,
    cachePersistent: false,
    defaultSource: 'auto',
    defaultTarget: 'ko',
    ...overrides,
  };
}

test('enforces structural message and content-part limits on Chat and Responses', async () => {
  const service = new GenerationService(testConfig(), new GenerationFakeRunner());
  await assert.rejects(
    () =>
      service.prepareChat(
        Array.from({ length: 513 }, () => ({ role: 'user', content: '' })),
        'gpt-5.6-sol',
      ),
    (error: unknown) =>
      error instanceof InputError && /at most 512 messages/i.test(error.message),
  );
  await assert.rejects(
    () =>
      service.prepareResponse(
        Array.from({ length: 513 }, () => ({ role: 'user', content: '' })),
        undefined,
        'gpt-5.6-sol',
      ),
    (error: unknown) =>
      error instanceof InputError && /at most 512 messages/i.test(error.message),
  );
  await assert.rejects(
    () =>
      service.prepareChat(
        [
          {
            role: 'user',
            content: Array.from({ length: 2049 }, () => ({ type: 'text', text: '' })),
          },
        ],
        'gpt-5.6-sol',
      ),
    (error: unknown) =>
      error instanceof InputError && /at most 2048 content parts/i.test(error.message),
  );
});

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function eventually(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail('Condition was not met before the test deadline');
}
