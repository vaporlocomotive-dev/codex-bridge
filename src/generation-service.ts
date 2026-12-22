import type { AppConfig } from './config.js';
import {
  ModelUnavailableError,
  type StructuredRunner,
  type TextRunOptions,
} from './app-server-client.js';
import {
  ImageInputError,
  SafeImageInputResolver,
  type ImageInputResolver,
} from './image-input.js';
import { InputError } from './translation-service.js';
import type {
  ChatMessage,
  CodexModel,
  GenerationInputPart,
  ImageDetail,
  RequestedReasoning,
  ResponseFormatSpec,
  TextGenerationResult,
} from './types.js';

export interface PreparedGeneration {
  developerInstructions?: string;
  historyItems: Array<Record<string, unknown>>;
  imageDetailFallback?: string;
  input: string;
  inputItems: GenerationInputPart[];
  messages: ChatMessage[];
  model: CodexModel;
  outputSchema?: Record<string, unknown>;
  reasoningEffort: string;
  reasoningFallback?: string;
  responseFormat?: ResponseFormatSpec;
  systemInstructions?: string;
}

export interface PrepareGenerationOptions {
  responseFormat?: ResponseFormatSpec;
  signal?: AbortSignal;
}

export type GenerationRunOptions = TextRunOptions;

export class GenerationQueueFullError extends Error {
  constructor() {
    super('Generation queue is full');
    this.name = 'GenerationQueueFullError';
  }
}

export class GenerationCancelledError extends Error {
  constructor(message = 'Codex generation was cancelled') {
    super(message);
    this.name = 'GenerationCancelledError';
  }
}

const MESSAGE_ROLES = new Set(['system', 'developer', 'user', 'assistant']);
const TEXT_PART_TYPES = new Set(['text', 'input_text', 'output_text']);
const IMAGE_DETAIL_VALUES = new Set<ImageDetail>(['auto', 'low', 'high', 'original']);
const MESSAGE_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_MESSAGES = 512;
const MAX_CONTENT_PARTS = 2_048;
const MAX_IMAGE_INPUTS = 8;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;
const REASONING_EFFORTS = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

export class GenerationService {
  private activeGenerations = 0;
  private readonly generationQueue: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    abort?: () => void;
  }> = [];
  private readonly imageResolver: ImageInputResolver;

  constructor(
    private readonly config: AppConfig,
    private readonly runner: StructuredRunner,
    imageResolver?: ImageInputResolver,
  ) {
    this.imageResolver =
      imageResolver ??
      new SafeImageInputResolver({
        timeoutMs: Math.min(config.requestTimeoutMs, 15_000),
      });
  }

  async prepareChat(
    messages: unknown,
    requestedModel?: unknown,
    reasoning: RequestedReasoning = {},
    options: PrepareGenerationOptions | AbortSignal = {},
  ): Promise<PreparedGeneration> {
    const normalizedOptions = normalizePrepareOptions(options);
    return this.prepare(
      normalizeMessages(messages, 'messages', 'chat'),
      requestedModel,
      reasoning,
      normalizedOptions,
    );
  }

  async prepareResponse(
    input: unknown,
    instructions?: unknown,
    requestedModel?: unknown,
    reasoning: RequestedReasoning = {},
    options: PrepareGenerationOptions | AbortSignal = {},
  ): Promise<PreparedGeneration> {
    const normalizedOptions = normalizePrepareOptions(options);
    const messages = normalizeResponseInput(input);
    if (instructions !== undefined && instructions !== null) {
      if (typeof instructions !== 'string') {
        throw new InputError('instructions must be a string or null');
      }
      messages.unshift({ role: 'developer', content: instructions });
    }
    return this.prepare(messages, requestedModel, reasoning, normalizedOptions);
  }

  async generate(
    prepared: PreparedGeneration,
    options: GenerationRunOptions = {},
  ): Promise<TextGenerationResult> {
    await this.acquireGenerationSlot(options.signal);
    try {
      throwIfAborted(options.signal, 'Codex generation was cancelled');
      const maxOutputChars = this.config.maxTextChars * 4;
      let streamedChars = 0;
      const {
        developerInstructions: _developerInstructions,
        inputItems: _inputItems,
        outputSchema: _outputSchema,
        reasoningEffort: _reasoningEffort,
        systemInstructions: _systemInstructions,
        ...runOptions
      } = options;
      let result: Awaited<ReturnType<StructuredRunner['runText']>>;
      try {
        result = await this.runner.runText(
          prepared.input,
          { id: prepared.model.id, model: prepared.model.model },
          {
            ...runOptions,
            ...(prepared.developerInstructions !== undefined
              ? { developerInstructions: prepared.developerInstructions }
              : {}),
            historyItems: prepared.historyItems,
            inputItems: prepared.inputItems.map(cloneInputPart),
            ...(prepared.outputSchema !== undefined
              ? { outputSchema: prepared.outputSchema }
              : {}),
            reasoningEffort: prepared.reasoningEffort,
            ...(prepared.systemInstructions !== undefined
              ? { systemInstructions: prepared.systemInstructions }
              : {}),
            onReady: async () => {
              throwIfAborted(options.signal, 'Codex generation was cancelled');
              await options.onReady?.();
              throwIfAborted(options.signal, 'Codex generation was cancelled');
            },
            onDelta: (delta) => {
              throwIfAborted(options.signal, 'Codex generation was cancelled');
              streamedChars += delta.length;
              if (streamedChars > maxOutputChars) {
                throw new Error('Codex output exceeded the configured safety limit');
              }
              options.onDelta?.(delta);
            },
          },
        );
        throwIfAborted(options.signal, 'Codex generation was cancelled');
      } catch (error) {
        if (options.signal?.aborted) {
          throw cancelledError(options.signal, 'Codex generation was cancelled');
        }
        throw error;
      }
      if (result.content.length > maxOutputChars) {
        throw new Error('Codex output exceeded the configured safety limit');
      }
      return {
        content: result.content,
        model: prepared.model.id,
        usage: result.usage,
        ...(result.moderated === true ? { moderated: true } : {}),
      };
    } finally {
      this.releaseGenerationSlot();
    }
  }

  private async prepare(
    messages: ChatMessage[],
    requestedModelValue?: unknown,
    reasoning: RequestedReasoning = {},
    options: PrepareGenerationOptions = {},
  ): Promise<PreparedGeneration> {
    const { signal, responseFormat } = options;
    const textCharacters = messages.reduce(
      (total, message) => total + messageTextLength(message),
      0,
    );
    if (textCharacters > this.config.maxTextChars * 2) {
      throw new InputError('Messages exceed the configured character limit');
    }

    let finalUserIndex = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]?.role === 'user') {
        finalUserIndex = index;
        break;
      }
    }
    const trailingMessages =
      finalUserIndex >= 0 ? messages.slice(finalUserIndex + 1) : messages;
    const trailingAssistant = trailingMessages.some((message) => message.role === 'assistant');
    const finalMessage = finalUserIndex >= 0 ? messages[finalUserIndex] : undefined;
    if (!finalMessage || trailingAssistant) {
      throw new InputError(
        trailingAssistant
          ? 'Assistant prefill is not supported; the final message must be a user message'
          : 'The final message must be a user message',
      );
    }

    throwIfAborted(signal, 'Codex generation was cancelled');
    const requestedModel = normalizeRequestedModel(requestedModelValue);
    const model = await waitForSignal(
      this.runner.resolveModel(requestedModel),
      signal,
      'Codex generation was cancelled',
    );
    throwIfAborted(signal, 'Codex generation was cancelled');

    const resolvedReasoning = resolveReasoningEffort(
      model,
      this.config.reasoningEffort,
      reasoning,
    );

    const imageCount = messages.reduce(
      (total, message) =>
        total + contentParts(message.content).filter((part) => part.type === 'image').length,
      0,
    );
    if (imageCount > MAX_IMAGE_INPUTS) {
      throw new InputError('A request may contain at most ' + MAX_IMAGE_INPUTS + ' images');
    }
    if (imageCount > 0 && !modelSupportsImages(model)) {
      throw new InputError('Model "' + model.id + '" does not support image input');
    }

    const resolved =
      imageCount > 0
        ? await resolveMessageImages(
            messages,
            this.imageResolver,
            MAX_TOTAL_IMAGE_BYTES,
            signal,
          )
        : { messages, imageDetailFallback: undefined };

    const resolvedMessages = resolved.messages;
    const resolvedFinalMessage = resolvedMessages[finalUserIndex];
    if (!resolvedFinalMessage || resolvedFinalMessage.role !== 'user') {
      throw new InputError('The final message must be a user message');
    }

    const inputItems = renderMessageParts(resolvedFinalMessage);
    const priorMessages = resolvedMessages.slice(0, finalUserIndex);
    const systemInstructions = combineRoleInstructions(resolvedMessages, 'system');
    const developerInstructions = combineRoleInstructions(resolvedMessages, 'developer');

    return {
      ...(developerInstructions !== undefined ? { developerInstructions } : {}),
      historyItems: priorMessages
        .filter((message) => message.role === 'user' || message.role === 'assistant')
        .map(toHistoryItem),
      ...(resolved.imageDetailFallback !== undefined
        ? { imageDetailFallback: resolved.imageDetailFallback }
        : {}),
      input: inputItems
        .filter(
          (part): part is Extract<GenerationInputPart, { type: 'text' }> =>
            part.type === 'text',
        )
        .map((part) => part.text)
        .join(''),
      inputItems: inputItems.map(cloneInputPart),
      messages: resolvedMessages,
      model,
      ...(responseFormat?.type === 'json_schema'
        ? { outputSchema: responseFormat.schema }
        : {}),
      reasoningEffort: resolvedReasoning.effort,
      ...(resolvedReasoning.fallback
        ? { reasoningFallback: resolvedReasoning.fallback }
        : {}),
      ...(responseFormat !== undefined ? { responseFormat } : {}),
      ...(systemInstructions !== undefined ? { systemInstructions } : {}),
    };
  }

  private acquireGenerationSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(cancelledError(signal, 'Codex generation was cancelled'));
    }
    if (this.activeGenerations < this.config.maxConcurrentGenerations) {
      this.activeGenerations += 1;
      return Promise.resolve();
    }
    if (this.generationQueue.length >= this.config.maxConcurrentGenerations * 64) {
      return Promise.reject(new GenerationQueueFullError());
    }
    return new Promise<void>((resolve, reject) => {
      const entry: {
        resolve: () => void;
        reject: (error: Error) => void;
        signal?: AbortSignal;
        abort?: () => void;
      } = { resolve, reject, signal };
      this.generationQueue.push(entry);
      if (signal) {
        entry.abort = () => {
          const index = this.generationQueue.indexOf(entry);
          if (index >= 0) {
            this.generationQueue.splice(index, 1);
            reject(cancelledError(signal, 'Codex generation was cancelled'));
          }
        };
        signal.addEventListener('abort', entry.abort, { once: true });
        if (signal.aborted) {
          entry.abort();
        }
      }
    });
  }

  private releaseGenerationSlot(): void {
    this.activeGenerations = Math.max(0, this.activeGenerations - 1);
    while (this.generationQueue.length > 0) {
      const next = this.generationQueue.shift();
      if (!next) {
        return;
      }
      if (next.abort) {
        next.signal?.removeEventListener('abort', next.abort);
      }
      if (next.signal?.aborted) {
        next.reject(cancelledError(next.signal, 'Codex generation was cancelled'));
        continue;
      }
      this.activeGenerations += 1;
      next.resolve();
      return;
    }
  }
}

export function normalizeReasoningEffort(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string' || !value.trim()) {
    throw new InputError(field + ' must be a reasoning effort string or null');
  }
  const lowered = value.trim().toLowerCase();
  const normalized = lowered === 'xhign' ? 'xhigh' : lowered;
  if (!REASONING_EFFORTS.has(normalized)) {
    throw new InputError(
      field + ' must be one of none, minimal, low, medium, high, xhigh, max, or ultra',
    );
  }
  return normalized;
}

function normalizePrepareOptions(
  options: PrepareGenerationOptions | AbortSignal,
): PrepareGenerationOptions {
  if (options instanceof AbortSignal) {
    return { signal: options };
  }
  return options;
}

function resolveReasoningEffort(
  model: CodexModel,
  configuredEffort: string,
  reasoning: RequestedReasoning,
): { effort: string; fallback?: string } {
  const explicitEffort = normalizeReasoningEffort(reasoning.effort, 'reasoning effort');
  if (reasoning.thinking === 'enabled' && explicitEffort === 'none') {
    throw new InputError('thinking.type=enabled cannot be combined with reasoning effort "none"');
  }
  const requestControlled = explicitEffort !== undefined || reasoning.thinking === 'disabled';
  const configured = configuredEffort.toLowerCase();
  const requestedEffort = reasoning.thinking === 'disabled'
    ? 'none'
    : reasoning.thinking === 'enabled' && explicitEffort === undefined && configured === 'none'
      ? 'minimal'
      : explicitEffort ?? configured;
  const supported = model.supportedReasoningEfforts.map((entry) => entry.reasoningEffort);
  if (supported.length === 0) {
    return { effort: requestedEffort };
  }
  const supportedNames = new Set(supported.map((effort) => effort.toLowerCase()));
  if (supportedNames.has(requestedEffort)) {
    return { effort: requestedEffort };
  }
  const allowFallback = reasoning.thinking === 'disabled' || explicitEffort === undefined;
  const fallbackNames = allowFallback
    ? requestedEffort === 'none'
      ? ['minimal', 'low']
      : requestedEffort === 'minimal'
        ? ['low']
        : []
    : [];
  for (const fallbackName of fallbackNames) {
    if (supportedNames.has(fallbackName)) {
      return {
        effort: fallbackName,
        fallback:
          (reasoning.thinking ? 'thinking.' + reasoning.thinking + ':' : '') +
          requestedEffort +
          '->' +
          fallbackName,
      };
    }
  }
  const message =
    'Reasoning effort "' +
    requestedEffort +
    '" is not supported by ' +
    model.id +
    '. Supported values: ' +
    supported.join(', ');
  if (requestControlled) {
    throw new InputError(message);
  }
  throw new ModelUnavailableError(message);
}

function normalizeResponseInput(input: unknown): ChatMessage[] {
  if (typeof input === 'string') {
    return [{ role: 'user', content: input }];
  }
  if (!Array.isArray(input) || input.length === 0) {
    throw new InputError('input must be a string or a non-empty message array');
  }
  if (input.length > MAX_MESSAGES) {
    throw new InputError('input supports at most ' + MAX_MESSAGES + ' messages');
  }
  let totalParts = 0;
  return input.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new InputError('input[' + index + '] must be a message object');
    }
    const raw = item as Record<string, unknown>;
    if (raw.type !== undefined && raw.type !== 'message') {
      throw new InputError('Only message input items are supported');
    }
    totalParts += Array.isArray(raw.content) ? raw.content.length : 1;
    if (totalParts > MAX_CONTENT_PARTS) {
      throw new InputError('input supports at most ' + MAX_CONTENT_PARTS + ' content parts');
    }
    return normalizeMessage(raw, 'input[' + index + ']', 'responses');
  });
}

function normalizeMessages(
  value: unknown,
  field: string,
  source: 'chat' | 'responses',
): ChatMessage[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new InputError(field + ' must be a non-empty array');
  }
  if (value.length > MAX_MESSAGES) {
    throw new InputError(field + ' supports at most ' + MAX_MESSAGES + ' messages');
  }
  let totalParts = 0;
  return value.map((message, index) => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw new InputError(field + '[' + index + '] must be a message object');
    }
    const raw = message as Record<string, unknown>;
    totalParts += Array.isArray(raw.content) ? raw.content.length : 1;
    if (totalParts > MAX_CONTENT_PARTS) {
      throw new InputError(
        field + ' supports at most ' + MAX_CONTENT_PARTS + ' content parts',
      );
    }
    return normalizeMessage(raw, field + '[' + index + ']', source);
  });
}

function normalizeMessage(
  raw: Record<string, unknown>,
  field: string,
  source: 'chat' | 'responses',
): ChatMessage {
  if (typeof raw.role !== 'string' || !MESSAGE_ROLES.has(raw.role)) {
    throw new InputError(
      field + '.role must be system, developer, user, or assistant',
    );
  }
  if (source === 'chat') {
    if (raw.tool_calls !== undefined && raw.tool_calls !== null) {
      throw new InputError(field + '.tool_calls is not supported');
    }
    if (raw.function_call !== undefined && raw.function_call !== null) {
      throw new InputError(field + '.function_call is not supported');
    }
    if (raw.audio !== undefined && raw.audio !== null) {
      throw new InputError(field + '.audio is not supported');
    }
    if (raw.refusal !== undefined && raw.refusal !== null) {
      throw new InputError(field + '.refusal is not supported');
    }
    if (
      raw.role === 'assistant' &&
      raw.annotations !== undefined &&
      raw.annotations !== null &&
      !Array.isArray(raw.annotations)
    ) {
      throw new InputError(field + '.annotations must be an array or null');
    }
  } else {
    if (raw.tool_calls !== undefined && raw.tool_calls !== null) {
      throw new InputError(field + '.tool_calls is not supported');
    }
    if (raw.function_call !== undefined && raw.function_call !== null) {
      throw new InputError(field + '.function_call is not supported');
    }
    if (raw.audio !== undefined && raw.audio !== null) {
      throw new InputError(field + '.audio is not supported');
    }
    if (raw.refusal !== undefined && raw.refusal !== null) {
      throw new InputError(field + '.refusal is not supported');
    }
    if (raw.id !== undefined && raw.id !== null && typeof raw.id !== 'string') {
      throw new InputError(field + '.id must be a string or null');
    }
    if (raw.status !== undefined && raw.status !== null && typeof raw.status !== 'string') {
      throw new InputError(field + '.status must be a string or null');
    }
  }

  const content = normalizeContent(raw.content, field + '.content', raw.role, source);
  const message: ChatMessage = { role: raw.role, content };
  if (raw.name !== undefined && raw.name !== null) {
    if (typeof raw.name !== 'string' || !MESSAGE_NAME_PATTERN.test(raw.name)) {
      throw new InputError(
        field + '.name must contain 1-64 ASCII letters, digits, underscores, or hyphens',
      );
    }
    message.name = raw.name;
  }
  return message;
}

function toHistoryItem(message: ChatMessage): Record<string, unknown> {
  const assistant = message.role === 'assistant';
  return {
    type: 'message',
    role: message.role,
    content: renderMessageParts(message).map((part) =>
      part.type === 'text'
        ? {
            type: assistant ? 'output_text' : 'input_text',
            text: part.text,
          }
        : {
            type: 'input_image',
            image_url: part.url,
            ...(part.detail !== undefined ? { detail: part.detail } : {}),
          },
    ),
  };
}

function renderMessageParts(message: ChatMessage): GenerationInputPart[] {
  const parts = contentParts(message.content).map(cloneInputPart);
  if (typeof message.name !== 'string') {
    return parts;
  }
  const prefix = '[speaker: ' + message.name + ']\n';
  const firstText = parts.find(
    (part): part is Extract<GenerationInputPart, { type: 'text' }> => part.type === 'text',
  );
  if (firstText) {
    firstText.text = prefix + firstText.text;
  } else {
    parts.unshift({ type: 'text', text: prefix });
  }
  return parts;
}

function renderMessageContent(message: ChatMessage): string {
  const content = message.content as string;
  return typeof message.name === 'string'
    ? '[speaker: ' + message.name + ']\n' + content
    : content;
}

function combineRoleInstructions(
  messages: ChatMessage[],
  role: 'system' | 'developer',
): string | undefined {
  const instructions = messages
    .filter((message) => message.role === role)
    .map(renderMessageContent)
    .filter((content): content is string => typeof content === 'string' && content.length > 0);
  return instructions.length > 0 ? instructions.join('\n\n') : undefined;
}

function normalizeContent(
  value: unknown,
  field: string,
  role: string,
  source: 'chat' | 'responses',
): string | GenerationInputPart[] {
  if (typeof value === 'string') {
    return value;
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new InputError(field + ' must be text or a non-empty content-part array');
  }
  const parts = value.map((part, index): GenerationInputPart => {
    if (!part || typeof part !== 'object' || Array.isArray(part)) {
      throw new InputError(field + '[' + index + '] must be a content part');
    }
    const raw = part as Record<string, unknown>;
    const partField = field + '[' + index + ']';
    if (typeof raw.type === 'string' && TEXT_PART_TYPES.has(raw.type)) {
      if (raw.type === 'output_text') {
        assertOnlyFields(raw, ['type', 'text', 'annotations', 'logprobs'], partField);
        if (
          raw.annotations !== undefined &&
          raw.annotations !== null &&
          !Array.isArray(raw.annotations)
        ) {
          throw new InputError(partField + '.annotations must be an array or null');
        }
        if (
          raw.logprobs !== undefined &&
          raw.logprobs !== null &&
          !Array.isArray(raw.logprobs)
        ) {
          throw new InputError(partField + '.logprobs must be an array or null');
        }
      } else {
        assertOnlyFields(raw, ['type', 'text'], partField);
      }
      if (typeof raw.text !== 'string') {
        throw new InputError(partField + '.text must be a string');
      }
      return { type: 'text', text: raw.text };
    }
    if (
      (source === 'chat' && raw.type === 'image_url') ||
      (source === 'responses' && raw.type === 'input_image')
    ) {
      if (role !== 'user') {
        throw new InputError('Images are only supported in user messages');
      }
      return source === 'chat'
        ? normalizeChatImagePart(raw, partField)
        : normalizeResponseImagePart(raw, partField);
    }
    throw new InputError('Only text and image content parts are supported');
  });
  return parts.some((part) => part.type === 'image')
    ? parts
    : parts.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

function normalizeChatImagePart(
  raw: Record<string, unknown>,
  field: string,
): GenerationInputPart {
  assertOnlyFields(raw, ['type', 'image_url'], field);
  const value = raw.image_url;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError(field + '.image_url must be an object');
  }
  const image = value as Record<string, unknown>;
  assertOnlyFields(image, ['url', 'detail'], field + '.image_url');
  const url = normalizeImageReference(image.url, field + '.image_url.url');
  const detail = normalizeImageDetail(image.detail, field + '.image_url.detail');
  return {
    type: 'image',
    url,
    ...(detail !== undefined ? { detail } : {}),
  };
}

function normalizeResponseImagePart(
  raw: Record<string, unknown>,
  field: string,
): GenerationInputPart {
  assertOnlyFields(raw, ['type', 'image_url', 'file_id', 'detail'], field);
  if (raw.file_id !== undefined && raw.file_id !== null) {
    throw new InputError(field + '.file_id is not supported because the Files API is unavailable');
  }
  const url = normalizeImageReference(raw.image_url, field + '.image_url');
  const detail = normalizeImageDetail(raw.detail, field + '.detail');
  return {
    type: 'image',
    url,
    ...(detail !== undefined ? { detail } : {}),
  };
}

function normalizeImageReference(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new InputError(field + ' must be a non-empty URL or data URL string');
  }
  return value.trim();
}

function normalizeImageDetail(value: unknown, field: string): ImageDetail | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string' || !IMAGE_DETAIL_VALUES.has(value as ImageDetail)) {
    throw new InputError(field + ' must be auto, low, high, original, or null');
  }
  return value as ImageDetail;
}

function contentParts(content: ChatMessage['content']): GenerationInputPart[] {
  return typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : content;
}

function messageTextLength(message: ChatMessage): number {
  return contentParts(message.content).reduce(
    (total, part) => total + (part.type === 'text' ? part.text.length : 0),
    0,
  );
}

function modelSupportsImages(model: CodexModel): boolean {
  return model.inputModalities?.some((modality) => modality.toLowerCase() === 'image') === true;
}

async function resolveMessageImages(
  messages: ChatMessage[],
  resolver: ImageInputResolver,
  maxTotalBytes: number,
  signal?: AbortSignal,
): Promise<{ messages: ChatMessage[]; imageDetailFallback?: string }> {
  let remainingBytes = maxTotalBytes;
  let usedLowDetailFallback = false;
  const resolvedByReference = new Map<string, { dataUrl: string; byteLength: number }>();
  const resolvedMessages: ChatMessage[] = [];

  for (const [messageIndex, message] of messages.entries()) {
    const preservedName = message.name !== undefined ? { name: message.name } : {};
    if (typeof message.content === 'string') {
      resolvedMessages.push({
        role: message.role,
        content: message.content,
        ...preservedName,
      });
      continue;
    }
    const content: GenerationInputPart[] = [];
    for (const [partIndex, part] of message.content.entries()) {
      if (part.type === 'text') {
        content.push({ type: 'text', text: part.text });
        continue;
      }
      throwIfAborted(signal, 'Image loading was cancelled');
      if (remainingBytes < 1) {
        throw new ImageInputError(
          'Images exceed the configured request byte limit',
          'image_too_large',
          413,
        );
      }
      let resolved = resolvedByReference.get(part.url);
      if (!resolved) {
        let loaded: { dataUrl: string; byteLength: number };
        try {
          loaded = await resolver.resolve(part.url, {
            field: 'messages[' + messageIndex + '].content[' + partIndex + ']',
            maxBytes: Math.min(remainingBytes, MAX_IMAGE_BYTES),
            ...(signal !== undefined ? { signal } : {}),
          });
        } catch (error) {
          if (signal?.aborted) {
            throw cancelledError(signal, 'Image loading was cancelled');
          }
          throw error;
        }
        throwIfAborted(signal, 'Image loading was cancelled');
        resolvedByReference.set(part.url, loaded);
        resolved = loaded;
      }
      if (resolved.byteLength > remainingBytes) {
        throw new ImageInputError(
          'Images exceed the configured request byte limit',
          'image_too_large',
          413,
        );
      }
      remainingBytes -= resolved.byteLength;
      const detail = appServerImageDetail(part.detail);
      usedLowDetailFallback ||= part.detail === 'low';
      content.push({
        type: 'image',
        url: resolved.dataUrl,
        detail,
      });
    }
    resolvedMessages.push({
      role: message.role,
      content,
      ...preservedName,
    });
  }
  return {
    messages: resolvedMessages,
    ...(usedLowDetailFallback ? { imageDetailFallback: 'low->high' } : {}),
  };
}

function appServerImageDetail(detail: ImageDetail | undefined): ImageDetail {
  if (detail === 'low') {
    return 'high';
  }
  return detail === undefined || detail === 'auto' ? 'original' : detail;
}

function cloneInputPart(part: GenerationInputPart): GenerationInputPart {
  return part.type === 'text'
    ? { type: 'text', text: part.text }
    : {
        type: 'image',
        url: part.url,
        ...(part.detail !== undefined ? { detail: part.detail } : {}),
      };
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

function assertOnlyFields(
  value: Record<string, unknown>,
  allowedFields: readonly string[],
  field: string,
): void {
  const allowed = new Set(allowedFields);
  const unsupported = Object.keys(value).find((key) => !allowed.has(key));
  if (unsupported) {
    const label = unsupported.length > 64 ? unsupported.slice(0, 61) + '...' : unsupported;
    throw new InputError(field + '.' + label + ' is not supported');
  }
}

function cancelledError(signal: AbortSignal, fallbackMessage: string): GenerationCancelledError {
  if (signal.reason instanceof GenerationCancelledError) {
    return signal.reason;
  }
  return new GenerationCancelledError(fallbackMessage);
}

function throwIfAborted(signal: AbortSignal | undefined, fallbackMessage: string): void {
  if (signal?.aborted) {
    throw cancelledError(signal, fallbackMessage);
  }
}

function waitForSignal<T>(
  operation: Promise<T>,
  signal: AbortSignal | undefined,
  fallbackMessage: string,
): Promise<T> {
  if (!signal) {
    return operation;
  }
  if (signal.aborted) {
    void operation.catch(() => undefined);
    return Promise.reject(cancelledError(signal, fallbackMessage));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = (): void => {
      finish(() => reject(cancelledError(signal, fallbackMessage)));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
    if (signal.aborted) {
      onAbort();
    }
  });
}
