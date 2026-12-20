import { randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AppConfig } from './config.js';
import { tokenMatches } from './auth.js';
import { ModelUnavailableError, UnsupportedModelError } from './app-server-client.js';
import {
  GenerationService,
  normalizeReasoningEffort,
  type PreparedGeneration,
} from './generation-service.js';
import { sanitizePublicErrorMessage } from './sanitize.js';
import { InputError, TranslationService } from './translation-service.js';
import type {
  CodexModel,
  RequestedReasoning,
  TokenUsage,
  TranslationRequest,
} from './types.js';

interface StatusProvider {
  getStatus(): Promise<{
    ready: boolean;
    authMode: string | null;
    planType: string | null;
    error?: string;
  }>;
}

type JsonObject = Record<string, unknown>;

class PayloadTooLargeError extends Error {
  constructor(message = 'Request body is too large') {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

class RequestTimeoutError extends Error {
  constructor(message = 'Request body timed out') {
    super(message);
    this.name = 'RequestTimeoutError';
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const LOOPBACK_HOST_PATTERN = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/i;

export function createHttpServer(
  config: AppConfig,
  localToken: string | null,
  client: StatusProvider,
  translations: TranslationService,
  generations: GenerationService,
): http.Server {
  const extraSecrets = localToken ? [localToken] : [];
  const server = http.createServer((request, response) => {
    void route(request, response).catch((error) =>
      sendError(response, error, extraSecrets, request),
    );
  });
  server.requestTimeout = config.requestTimeoutMs + 10_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  return server;

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!isAllowedLoopbackHost(request.headers.host)) {
      sendJson(response, 403, {
        error: { message: 'Forbidden Host header', type: 'forbidden_error' },
      });
      return;
    }
    if (request.headers.origin !== undefined && !isAllowedLoopbackOrigin(request.headers.origin)) {
      sendJson(response, 403, {
        error: { message: 'Forbidden Origin header', type: 'forbidden_error' },
      });
      return;
    }
    const secFetchSite = request.headers['sec-fetch-site'];
    if (
      request.headers.origin === undefined &&
      typeof secFetchSite === 'string' &&
      secFetchSite.split(',').some((value) => value.trim().toLowerCase() === 'cross-site')
    ) {
      sendJson(response, 403, {
        error: { message: 'Cross-site browser requests are forbidden', type: 'forbidden_error' },
      });
      return;
    }

    const method = request.method ?? 'GET';
    const pathname = parseRequestPathname(request.url);

    if (method === 'GET' && pathname === '/') {
      sendJson(response, 200, {
        name: 'Codex Bridge',
        compatibility: 'OpenAI-compatible text subset',
        endpoints: [
          '/health',
          '/v1/models',
          '/v1/models/{id}',
          '/v1/chat/completions',
          '/v1/responses',
          '/translate (optional translation helper)',
        ],
      });
      return;
    }
    if (method === 'GET' && pathname === '/health') {
      const status = await client.getStatus();
      sendJson(response, status.ready ? 200 : 503, {
        status: status.ready ? 'ok' : 'unavailable',
        engine: 'codex-app-server',
        auth_mode: status.authMode,
        plan_type: status.planType,
        error: status.error ? sanitizePublicErrorMessage(status.error, extraSecrets) : undefined,
      });
      return;
    }

    if (!tokenMatches(localToken, request.headers.authorization)) {
      sendJson(
        response,
        401,
        {
          error: { message: 'Missing or invalid local bearer token', type: 'authentication_error' },
        },
        { 'WWW-Authenticate': 'Bearer' },
      );
      return;
    }

    if (method === 'GET' && pathname === '/v1/models') {
      const models = await translations.listModels();
      sendJson(response, 200, {
        object: 'list',
        data: models.map(toModelResponse),
      });
      return;
    }

    if (method === 'GET' && pathname.startsWith('/v1/models/')) {
      const requestedId = decodeModelId(pathname.slice('/v1/models/'.length));
      const models = await translations.listModels();
      const normalized = requestedId.toLowerCase();
      const model = models.find((entry) => entry.id.toLowerCase() === normalized);
      if (!model) {
        throw new UnsupportedModelError(requestedId, models.map((entry) => entry.id));
      }
      sendJson(response, 200, toModelResponse(model));
      return;
    }

    if (method === 'POST' && (pathname === '/translate' || pathname === '/v1/translate')) {
      const body = await readJson<TranslationRequest>(
        request,
        config.bodyLimitBytes,
        config.requestTimeoutMs,
      );
      const result = await translations.translate(body);
      const isSingle = typeof body.text === 'string';
      sendJson(response, 200, {
        translation: isSingle ? result.translations[0] : undefined,
        translations: result.translations,
        cached: isSingle ? result.cached[0] : result.cached,
        duration_ms: result.durationMs,
        engine: 'codex',
        model: result.model,
      });
      return;
    }

    if (method === 'POST' && pathname === '/v1/chat/completions') {
      const body = await readObject(request, config.bodyLimitBytes, config.requestTimeoutMs);
      const advisoryParameters = validateChatRequest(body);
      const reasoning = parseChatReasoning(body);
      const prepared = await generations.prepareChat(body.messages, body.model, reasoning);
      setAdvisoryParametersHeader(response, advisoryParameters);
      setReasoningHeaders(response, prepared);
      if (body.stream === true) {
        await streamChatCompletion(
          request,
          response,
          config,
          generations,
          prepared,
          body,
          extraSecrets,
        );
      } else {
        const abortController = requestAbortController(request, response);
        const result = await generations.generate(prepared, { signal: abortController.signal });
        sendChatCompletion(response, result.content, result.model, result.usage);
      }
      return;
    }

    if (method === 'POST' && pathname === '/v1/responses') {
      const body = await readObject(request, config.bodyLimitBytes, config.requestTimeoutMs);
      const advisoryParameters = validateResponsesRequest(body);
      const reasoning = parseResponsesReasoning(body);
      const prepared = await generations.prepareResponse(
        body.input,
        body.instructions,
        body.model,
        reasoning,
      );
      setAdvisoryParametersHeader(response, advisoryParameters);
      setReasoningHeaders(response, prepared);
      if (body.stream === true) {
        await streamResponse(request, response, config, generations, prepared, body, extraSecrets);
      } else {
        const abortController = requestAbortController(request, response);
        const result = await generations.generate(prepared, { signal: abortController.signal });
        const ids = responseIds();
        sendJson(
          response,
          200,
          createResponseObject(
            ids,
            result.model,
            result.content,
            body,
            prepared.reasoningEffort,
            'completed',
            result.usage,
          ),
        );
      }
      return;
    }

    sendJson(response, 404, {
      error: { message: 'Route not found', type: 'not_found_error' },
    });
  }
}

export async function shutdownServer(
  server: http.Server,
  stopBackend: () => Promise<void>,
  forceCloseTimeoutMs = 2_000,
): Promise<void> {
  const closed = new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  await stopBackend();
  const closeIdle = () => server.closeIdleConnections?.();
  closeIdle();
  setImmediate(closeIdle);
  const idleInterval = setInterval(closeIdle, 25);
  idleInterval.unref();
  let forceTimer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      closed,
      new Promise<void>((resolve) => {
        forceTimer = setTimeout(() => {
          server.closeAllConnections?.();
          resolve();
        }, forceCloseTimeoutMs);
        forceTimer.unref();
      }),
    ]);
  } finally {
    clearInterval(idleInterval);
    if (forceTimer) {
      clearTimeout(forceTimer);
    }
  }
  await closed;
}

async function readObject(
  request: IncomingMessage,
  limit: number,
  timeoutMs: number,
): Promise<JsonObject> {
  const value = await readJson<unknown>(request, limit, timeoutMs);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError('Request body must be an object');
  }
  return value as JsonObject;
}

async function readJson<T>(
  request: IncomingMessage,
  limit: number,
  timeoutMs: number,
): Promise<T> {
  const rawContentLength = request.headers['content-length'];
  if (rawContentLength !== undefined) {
    const contentLength = Number(rawContentLength);
    if (!Number.isFinite(contentLength) || contentLength < 0) {
      throw new InputError('Content-Length header is invalid');
    }
    if (contentLength > limit) {
      throw new PayloadTooLargeError();
    }
  }

  const bodyTimeoutMs = Math.min(timeoutMs, 30_000);
  const rawBody = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
      request.off('aborted', onAborted);
    };

    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };

    const timer = setTimeout(() => {
      fail(new RequestTimeoutError());
    }, bodyTimeoutMs);

    const onData = (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) {
        fail(new PayloadTooLargeError());
        return;
      }
      chunks.push(buffer);
    };

    const onEnd = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };

    const onError = (error: Error) => fail(error);
    const onAborted = () => fail(new InputError('Request body was aborted'));

    request.on('data', onData);
    request.once('end', onEnd);
    request.once('error', onError);
    request.once('aborted', onAborted);
  });

  try {
    return JSON.parse(rawBody.toString('utf8')) as T;
  } catch {
    throw new InputError('Request body must be valid JSON');
  }
}

function validateChatRequest(body: JsonObject): string[] {
  validateStream(body.stream);
  const advisoryParameters = validateAdvisoryParameters(body, [
    ['max_tokens', 'positiveInteger'],
    ['max_completion_tokens', 'positiveInteger'],
    ['temperature', 'temperature'],
    ['top_p', 'probability'],
  ]);
  if (body.n !== undefined && body.n !== null && body.n !== 1) {
    throw new InputError('Only n=1 is supported');
  }
  if (
    body.tools !== undefined &&
    body.tools !== null &&
    (!Array.isArray(body.tools) || body.tools.length > 0)
  ) {
    throw new InputError('Tool calling is not supported');
  }
  if (body.tool_choice !== undefined && body.tool_choice !== null && body.tool_choice !== 'none') {
    throw new InputError('Only tool_choice="none" is supported');
  }
  if (body.store !== undefined && body.store !== null && body.store !== false) {
    throw new InputError('Stored completions are not supported');
  }
  if (
    body.parallel_tool_calls !== undefined &&
    body.parallel_tool_calls !== null &&
    body.parallel_tool_calls !== false
  ) {
    throw new InputError('parallel_tool_calls is not supported');
  }
  rejectPresent(body, [
    'functions',
    'function_call',
    'audio',
    'stop',
    'presence_penalty',
    'frequency_penalty',
    'seed',
    'logit_bias',
    'logprobs',
    'top_logprobs',
    'verbosity',
    'service_tier',
    'prediction',
    'web_search_options',
  ]);
  if (body.stream_options !== undefined && body.stream_options !== null) {
    if (body.stream !== true) {
      throw new InputError('stream_options requires stream=true');
    }
    const options = body.stream_options;
    if (
      !options ||
      typeof options !== 'object' ||
      Array.isArray(options) ||
      Object.keys(options).some((key) => key !== 'include_usage') ||
      ((options as JsonObject).include_usage !== undefined &&
        typeof (options as JsonObject).include_usage !== 'boolean')
    ) {
      throw new InputError('stream_options supports only include_usage');
    }
  }
  if (body.modalities !== undefined && body.modalities !== null) {
    if (
      !Array.isArray(body.modalities) ||
      body.modalities.length !== 1 ||
      body.modalities[0] !== 'text'
    ) {
      throw new InputError('Only text output is supported');
    }
  }
  if (body.response_format !== undefined && body.response_format !== null) {
    const format = body.response_format;
    if (
      !format ||
      typeof format !== 'object' ||
      Array.isArray(format) ||
      (format as JsonObject).type !== 'text'
    ) {
      throw new InputError('Only text response_format is supported');
    }
  }
  return advisoryParameters;
}

function validateResponsesRequest(body: JsonObject): string[] {
  validateStream(body.stream);
  const advisoryParameters = validateAdvisoryParameters(body, [
    ['max_output_tokens', 'positiveInteger'],
  ]);
  if (!Object.hasOwn(body, 'input')) {
    throw new InputError('input is required');
  }
  if (body.store !== undefined && body.store !== null && body.store !== false) {
    throw new InputError('Stored responses are not supported');
  }
  if (body.background !== undefined && body.background !== null && body.background !== false) {
    throw new InputError('Background responses are not supported');
  }
  if (
    body.tools !== undefined &&
    body.tools !== null &&
    (!Array.isArray(body.tools) || body.tools.length > 0)
  ) {
    throw new InputError('Tool calling is not supported');
  }
  if (
    body.tool_choice !== undefined &&
    body.tool_choice !== null &&
    body.tool_choice !== 'none'
  ) {
    throw new InputError('Only tool_choice="none" is supported');
  }
  if (
    body.parallel_tool_calls !== undefined &&
    body.parallel_tool_calls !== null &&
    body.parallel_tool_calls !== false
  ) {
    throw new InputError('parallel_tool_calls is not supported');
  }
  if (body.truncation !== undefined && body.truncation !== 'disabled') {
    throw new InputError('Only truncation="disabled" is supported');
  }
  validateMetadata(body.metadata);
  rejectPresent(body, [
    'previous_response_id',
    'conversation',
    'prompt',
    'max_tool_calls',
    'temperature',
    'top_p',
    'service_tier',
  ]);
  if (body.text !== undefined && body.text !== null) {
    const text = body.text;
    if (!text || typeof text !== 'object' || Array.isArray(text)) {
      throw new InputError('text must be an object');
    }
    const format = (text as JsonObject).format;
    if (format !== undefined) {
      if (
        !format ||
        typeof format !== 'object' ||
        Array.isArray(format) ||
        (format as JsonObject).type !== 'text'
      ) {
        throw new InputError('Only plain text responses are supported');
      }
    }
  }
  return advisoryParameters;
}

function validateStream(value: unknown): void {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new InputError('stream must be a boolean');
  }
}

function parseChatReasoning(body: JsonObject): RequestedReasoning {
  const effort = normalizeReasoningEffort(body.reasoning_effort, 'reasoning_effort');
  const thinking = parseThinkingType(body.thinking);
  return {
    ...(effort ? { effort } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

function parseResponsesReasoning(body: JsonObject): RequestedReasoning {
  const value = body.reasoning;
  if (value === undefined || value === null) {
    return {};
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError('reasoning must be an object or null');
  }
  const reasoning = value as JsonObject;
  const unsupported = Object.keys(reasoning).find(
    (key) => key !== 'effort' && key !== 'summary',
  );
  if (unsupported) {
    throw new InputError('reasoning.' + unsupported + ' is not supported');
  }
  if (reasoning.summary !== undefined && reasoning.summary !== null) {
    throw new InputError('reasoning.summary is not supported');
  }
  const effort = normalizeReasoningEffort(reasoning.effort, 'reasoning.effort');
  return effort ? { effort } : {};
}

function parseThinkingType(value: unknown): RequestedReasoning['thinking'] {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError('thinking must be an object or null');
  }
  const thinking = value as JsonObject;
  if (Object.keys(thinking).some((key) => key !== 'type')) {
    throw new InputError('thinking supports only type');
  }
  if (typeof thinking.type !== 'string') {
    throw new InputError('thinking.type must be enabled or disabled');
  }
  const type = thinking.type.trim().toLowerCase();
  if (type !== 'enabled' && type !== 'disabled') {
    throw new InputError('thinking.type must be enabled or disabled');
  }
  return type;
}

function rejectPresent(body: JsonObject, fields: string[]): void {
  const field = fields.find((name) => body[name] !== undefined && body[name] !== null);
  if (field) {
    throw new InputError(field + ' is not supported');
  }
}

type AdvisoryParameterKind = 'positiveInteger' | 'temperature' | 'probability';

function validateAdvisoryParameters(
  body: JsonObject,
  specifications: Array<readonly [string, AdvisoryParameterKind]>,
): string[] {
  const present: string[] = [];
  for (const [field, kind] of specifications) {
    const value = body[field];
    if (value === undefined || value === null) {
      continue;
    }
    if (kind === 'positiveInteger') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        throw new InputError(field + ' must be a positive integer or null');
      }
    } else if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      (kind === 'temperature' ? value < 0 || value > 2 : value < 0 || value > 1)
    ) {
      throw new InputError(
        field +
          (kind === 'temperature'
            ? ' must be between 0 and 2 or null'
            : ' must be between 0 and 1 or null'),
      );
    }
    present.push(field);
  }
  return present;
}

function setAdvisoryParametersHeader(response: ServerResponse, fields: string[]): void {
  if (fields.length > 0) {
    response.setHeader('X-Codex-Bridge-Advisory-Parameters', fields.join(', '));
  }
}

function setReasoningHeaders(response: ServerResponse, prepared: PreparedGeneration): void {
  response.setHeader('X-Codex-Bridge-Reasoning-Effort', prepared.reasoningEffort);
  if (prepared.reasoningFallback) {
    response.setHeader('X-Codex-Bridge-Reasoning-Fallback', prepared.reasoningFallback);
  }
}

function sendChatCompletion(
  response: ServerResponse,
  content: string,
  model: string,
  usage: TokenUsage | null,
): void {
  sendJson(response, 200, {
    id: 'chatcmpl-' + randomUUID(),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content, refusal: null, annotations: [] },
        logprobs: null,
        finish_reason: 'stop',
      },
    ],
    usage: toChatUsage(usage),
  });
}

const MIN_SSE_BUFFER_BYTES = 1_048_576;

function sseMaxBufferedBytes(config: AppConfig): number {
  return Math.max(MIN_SSE_BUFFER_BYTES, config.maxTextChars * 24);
}

async function streamChatCompletion(
  request: IncomingMessage,
  response: ServerResponse,
  config: AppConfig,
  generations: GenerationService,
  prepared: PreparedGeneration,
  requestBody: JsonObject,
  extraSecrets: readonly string[],
): Promise<void> {
  const id = 'chatcmpl-' + randomUUID();
  const created = Math.floor(Date.now() / 1000);
  const abortController = requestAbortController(request, response);
  const includeUsage =
    (requestBody.stream_options as JsonObject | undefined)?.include_usage === true;
  const maxBufferedBytes = sseMaxBufferedBytes(config);
  let streamed = '';
  try {
    const result = await generations.generate(prepared, {
      signal: abortController.signal,
      onReady: async () => {
        startSse(response);
        await writeChatChunkAsync(
          response,
          id,
          created,
          prepared.model.id,
          { role: 'assistant', content: '' },
          null,
          abortController.signal,
          config.requestTimeoutMs,
        );
      },
      onDelta: (delta) => {
        streamed += delta;
        writeChatChunk(
          response,
          id,
          created,
          prepared.model.id,
          { content: delta },
          null,
          maxBufferedBytes,
        );
      },
    });
    if (!streamed && result.content) {
      streamed = result.content;
      await writeChatChunkAsync(
        response,
        id,
        created,
        result.model,
        { content: result.content },
        null,
        abortController.signal,
        config.requestTimeoutMs,
      );
    }
    if (streamed !== result.content) {
      throw new Error('Codex streamed output did not match the final response');
    }
    await writeChatChunkAsync(
      response,
      id,
      created,
      result.model,
      {},
      'stop',
      abortController.signal,
      config.requestTimeoutMs,
    );
    if (includeUsage) {
      await writeSseDataAsync(
        response,
        {
          id,
          object: 'chat.completion.chunk',
          created,
          model: result.model,
          choices: [],
          usage: toChatUsage(result.usage),
        },
        abortController.signal,
        config.requestTimeoutMs,
      );
    }
    if (!response.destroyed && !response.writableEnded) {
      response.end('data: [DONE]\n\n');
    }
  } catch (error) {
    if (!response.headersSent) {
      throw error;
    }
    if (!response.destroyed && !response.writableEnded && !abortController.signal.aborted) {
      try {
        writeSseFrameBestEffort(
          response,
          formatSseData({ error: streamErrorBody(error, extraSecrets) }),
        );
        response.end();
      } catch {
        response.destroy();
      }
    } else if (!response.destroyed) {
      response.destroy();
    }
  }
}

function chatChunkPayload(
  id: string,
  created: number,
  model: string,
  delta: JsonObject,
  finishReason: string | null,
): JsonObject {
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
  };
}

function writeChatChunk(
  response: ServerResponse,
  id: string,
  created: number,
  model: string,
  delta: JsonObject,
  finishReason: string | null,
  maxBufferedBytes: number,
): void {
  writeSseData(
    response,
    chatChunkPayload(id, created, model, delta, finishReason),
    maxBufferedBytes,
  );
}

async function writeChatChunkAsync(
  response: ServerResponse,
  id: string,
  created: number,
  model: string,
  delta: JsonObject,
  finishReason: string | null,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  await writeSseDataAsync(
    response,
    chatChunkPayload(id, created, model, delta, finishReason),
    signal,
    timeoutMs,
  );
}

async function streamResponse(
  request: IncomingMessage,
  response: ServerResponse,
  config: AppConfig,
  generations: GenerationService,
  prepared: PreparedGeneration,
  requestBody: JsonObject,
  extraSecrets: readonly string[],
): Promise<void> {
  const ids = responseIds();
  const abortController = requestAbortController(request, response);
  const maxBufferedBytes = sseMaxBufferedBytes(config);
  let sequence = 0;
  let streamed = '';
  const buildEvent = (type: string, body: JsonObject): JsonObject => ({
    type,
    sequence_number: sequence++,
    ...body,
  });
  const event = (type: string, body: JsonObject) => {
    writeResponseEvent(response, buildEvent(type, body), maxBufferedBytes);
  };
  const eventAsync = (type: string, body: JsonObject) =>
    writeResponseEventAsync(
      response,
      buildEvent(type, body),
      abortController.signal,
      config.requestTimeoutMs,
    );
  const eventBestEffort = (type: string, body: JsonObject) => {
    writeSseFrameBestEffort(response, formatResponseEvent(buildEvent(type, body)));
  };
  try {
    const result = await generations.generate(prepared, {
      signal: abortController.signal,
      onReady: async () => {
        startSse(response);
        await eventAsync('response.created', {
          response: createResponseObject(
            ids,
            prepared.model.id,
            '',
            requestBody,
            prepared.reasoningEffort,
            'in_progress',
            null,
          ),
        });
        await eventAsync('response.in_progress', {
          response: createResponseObject(
            ids,
            prepared.model.id,
            '',
            requestBody,
            prepared.reasoningEffort,
            'in_progress',
            null,
          ),
        });
        await eventAsync('response.output_item.added', {
          output_index: 0,
          item: responseMessage(ids.messageId, '', 'in_progress'),
        });
        await eventAsync('response.content_part.added', {
          item_id: ids.messageId,
          output_index: 0,
          content_index: 0,
          part: outputTextPart(''),
        });
      },
      onDelta: (delta) => {
        streamed += delta;
        event('response.output_text.delta', {
          item_id: ids.messageId,
          output_index: 0,
          content_index: 0,
          delta,
          logprobs: [],
        });
      },
    });
    if (!streamed && result.content) {
      streamed = result.content;
      await eventAsync('response.output_text.delta', {
        item_id: ids.messageId,
        output_index: 0,
        content_index: 0,
        delta: result.content,
        logprobs: [],
      });
    }
    if (streamed !== result.content) {
      throw new Error('Codex streamed output did not match the final response');
    }
    await eventAsync('response.output_text.done', {
      item_id: ids.messageId,
      output_index: 0,
      content_index: 0,
      text: result.content,
      logprobs: [],
    });
    await eventAsync('response.content_part.done', {
      item_id: ids.messageId,
      output_index: 0,
      content_index: 0,
      part: outputTextPart(result.content),
    });
    await eventAsync('response.output_item.done', {
      output_index: 0,
      item: responseMessage(ids.messageId, result.content, 'completed'),
    });
    await eventAsync('response.completed', {
      response: createResponseObject(
        ids,
        result.model,
        result.content,
        requestBody,
        prepared.reasoningEffort,
        'completed',
        result.usage,
      ),
    });
    if (!response.destroyed && !response.writableEnded) {
      response.end();
    }
  } catch (error) {
    if (!response.headersSent) {
      throw error;
    }
    if (!response.destroyed && !response.writableEnded && !abortController.signal.aborted) {
      try {
        eventBestEffort('error', {
          code: 'codex_bridge_error',
          message: sanitizePublicErrorMessage(error, extraSecrets),
          param: null,
        });
        eventBestEffort('response.failed', {
          response: createFailedResponse(
            ids,
            prepared.model.id,
            requestBody,
            prepared.reasoningEffort,
            error,
            extraSecrets,
          ),
        });
        response.end();
      } catch {
        response.destroy();
      }
    } else if (!response.destroyed) {
      response.destroy();
    }
  }
}

interface ResponseIds {
  responseId: string;
  messageId: string;
  createdAt: number;
}

function responseIds(): ResponseIds {
  return {
    responseId: 'resp_' + randomUUID().replaceAll('-', ''),
    messageId: 'msg_' + randomUUID().replaceAll('-', ''),
    createdAt: Math.floor(Date.now() / 1000),
  };
}

function createResponseObject(
  ids: ResponseIds,
  model: string,
  content: string,
  requestBody: JsonObject,
  reasoningEffort: string,
  status: 'in_progress' | 'completed',
  usage: TokenUsage | null,
): JsonObject {
  const completed = status === 'completed';
  return {
    id: ids.responseId,
    object: 'response',
    created_at: ids.createdAt,
    status,
    completed_at: completed ? Math.floor(Date.now() / 1000) : null,
    error: null,
    incomplete_details: null,
    instructions: typeof requestBody.instructions === 'string' ? requestBody.instructions : null,
    max_output_tokens: null,
    model,
    output: completed ? [responseMessage(ids.messageId, content, 'completed')] : [],
    output_text: completed ? content : '',
    parallel_tool_calls: false,
    previous_response_id: null,
    reasoning: { effort: reasoningEffort, summary: null },
    store: false,
    temperature: null,
    text: { format: { type: 'text' } },
    tool_choice: 'none',
    tools: [],
    top_p: null,
    truncation: 'disabled',
    usage: completed ? toResponseUsage(usage) : null,
    metadata:
      requestBody.metadata &&
      typeof requestBody.metadata === 'object' &&
      !Array.isArray(requestBody.metadata)
        ? requestBody.metadata
        : {},
  };
}

function createFailedResponse(
  ids: ResponseIds,
  model: string,
  requestBody: JsonObject,
  reasoningEffort: string,
  error: unknown,
  extraSecrets: readonly string[],
): JsonObject {
  return {
    ...createResponseObject(
      ids,
      model,
      '',
      requestBody,
      reasoningEffort,
      'in_progress',
      null,
    ),
    status: 'failed',
    completed_at: Math.floor(Date.now() / 1000),
    error: { code: 'codex_bridge_error', message: sanitizePublicErrorMessage(error, extraSecrets) },
  };
}

function responseMessage(
  id: string,
  content: string,
  status: 'in_progress' | 'completed',
): JsonObject {
  return {
    id,
    type: 'message',
    status,
    role: 'assistant',
    content: status === 'completed' ? [outputTextPart(content)] : [],
  };
}

function outputTextPart(text: string): JsonObject {
  return { type: 'output_text', text, annotations: [], logprobs: [] };
}

function toChatUsage(usage: TokenUsage | null): JsonObject | null {
  if (!usage) {
    return null;
  }
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    prompt_tokens_details: { cached_tokens: usage.cachedInputTokens, audio_tokens: 0 },
    completion_tokens_details: {
      reasoning_tokens: usage.reasoningOutputTokens,
      audio_tokens: 0,
      accepted_prediction_tokens: 0,
      rejected_prediction_tokens: 0,
    },
  };
}

function toResponseUsage(usage: TokenUsage | null): JsonObject | null {
  if (!usage) {
    return null;
  }
  return {
    input_tokens: usage.inputTokens,
    input_tokens_details: { cached_tokens: usage.cachedInputTokens },
    output_tokens: usage.outputTokens,
    output_tokens_details: { reasoning_tokens: usage.reasoningOutputTokens },
    total_tokens: usage.totalTokens,
  };
}

function requestAbortController(
  request: IncomingMessage,
  response: ServerResponse,
): AbortController {
  const controller = new AbortController();
  if (
    request.aborted ||
    (!response.writableEnded &&
      (response.closed || response.destroyed || request.socket?.destroyed === true))
  ) {
    controller.abort();
    return controller;
  }
  request.once('aborted', () => controller.abort());
  response.once('close', () => {
    if (!response.writableEnded) {
      controller.abort();
    }
  });
  return controller;
}

function startSse(response: ServerResponse): void {
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  });
  response.flushHeaders();
}

function formatSseData(value: unknown): string {
  return 'data: ' + JSON.stringify(value) + '\n\n';
}

function formatResponseEvent(value: JsonObject): string {
  return 'event: ' + value.type + '\n' + 'data: ' + JSON.stringify(value) + '\n\n';
}

function writeSseFrameBestEffort(response: ServerResponse, frame: string): void {
  if (!response.destroyed && !response.writableEnded) {
    response.write(frame);
  }
}

function writeSseFrame(
  response: ServerResponse,
  frame: string,
  maxBufferedBytes: number,
): void {
  if (!response.destroyed && !response.writableEnded) {
    const drained = response.write(frame);
    if (!drained && response.writableLength > maxBufferedBytes) {
      throw new Error('SSE client is too slow');
    }
  }
}

async function writeSseFrameAsync(
  response: ServerResponse,
  frame: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  if (response.destroyed || response.writableEnded) {
    return;
  }
  if (response.write(frame)) {
    return;
  }
  await waitForDrain(response, signal, timeoutMs);
}

function waitForDrain(
  response: ServerResponse,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  if (response.destroyed || response.writableEnded) {
    return Promise.resolve();
  }
  if (signal.aborted) {
    return Promise.reject(new Error('Codex generation was cancelled'));
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      response.off('drain', onDrain);
      response.off('close', onClose);
      response.off('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      if (response.writableEnded) {
        resolve();
      } else {
        reject(new Error('Codex generation was cancelled'));
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error('Codex generation was cancelled'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('SSE client is too slow'));
    }, timeoutMs);
    response.once('drain', onDrain);
    response.once('close', onClose);
    response.once('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function writeSseData(
  response: ServerResponse,
  value: unknown,
  maxBufferedBytes: number,
): void {
  writeSseFrame(response, formatSseData(value), maxBufferedBytes);
}

function writeSseDataAsync(
  response: ServerResponse,
  value: unknown,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  return writeSseFrameAsync(response, formatSseData(value), signal, timeoutMs);
}

function writeResponseEvent(
  response: ServerResponse,
  value: JsonObject,
  maxBufferedBytes: number,
): void {
  writeSseFrame(response, formatResponseEvent(value), maxBufferedBytes);
}

function writeResponseEventAsync(
  response: ServerResponse,
  value: JsonObject,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  return writeSseFrameAsync(response, formatResponseEvent(value), signal, timeoutMs);
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  value: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (response.destroyed) {
    return;
  }
  if (response.headersSent) {
    response.end();
    return;
  }
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  response.end(body);
}

function decodeModelId(value: string): string {
  if (!value || value.includes('/')) {
    throw new InputError('Model ID is invalid');
  }
  try {
    const decoded = decodeURIComponent(value).trim();
    if (!decoded || decoded.includes('/')) {
      throw new InputError('Model ID is invalid');
    }
    return decoded;
  } catch (error) {
    if (error instanceof InputError) {
      throw error;
    }
    throw new InputError('Model ID is invalid');
  }
}

function toModelResponse(model: CodexModel): JsonObject {
  return {
    id: model.id,
    object: 'model',
    created: 0,
    owned_by: 'openai',
    display_name: model.displayName,
    is_default: model.isDefault,
    default_reasoning_effort: model.defaultReasoningEffort,
    supported_reasoning_efforts: model.supportedReasoningEfforts.map(
      (effort) => effort.reasoningEffort,
    ),
    input_modalities: model.inputModalities,
  };
}

function streamErrorBody(error: unknown, extraSecrets: readonly string[]): JsonObject {
  return {
    message: sanitizePublicErrorMessage(error, extraSecrets),
    type: 'codex_bridge_error',
    code: 'codex_bridge_error',
  };
}

function isAllowedLoopbackHost(hostHeader: unknown): boolean {
  if (typeof hostHeader !== 'string') {
    return false;
  }
  const match = LOOPBACK_HOST_PATTERN.exec(hostHeader);
  if (!match) {
    return false;
  }
  const portString = match[1];
  if (portString !== undefined) {
    const port = Number(portString);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return false;
    }
  }
  return true;
}

function isAllowedLoopbackOrigin(originHeader: unknown): boolean {
  if (typeof originHeader !== 'string') {
    return false;
  }
  try {
    const parsed = new URL(originHeader);
    return (
      parsed.origin === originHeader &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

function parseRequestPathname(rawUrl: string | undefined): string {
  const value = rawUrl ?? '/';
  if (!value.startsWith('/') || value.startsWith('//')) {
    throw new InputError('Request URL is invalid');
  }
  try {
    const parsed = new URL(value, 'http://127.0.0.1');
    if (parsed.origin !== 'http://127.0.0.1') {
      throw new InputError('Request URL is invalid');
    }
    return parsed.pathname;
  } catch {
    throw new InputError('Request URL is invalid');
  }
}

function validateMetadata(value: unknown): void {
  if (value === undefined || value === null) {
    return;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError('metadata must be a plain object or null');
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 16) {
    throw new InputError('metadata supports at most 16 entries');
  }
  for (const [key, entryValue] of entries) {
    if (key.length > 64) {
      throw new InputError('metadata keys must be at most 64 characters');
    }
    if (typeof entryValue !== 'string' || entryValue.length > 512) {
      throw new InputError('metadata values must be strings of at most 512 characters');
    }
  }
}

function sendError(
  response: ServerResponse,
  error: unknown,
  extraSecrets: readonly string[],
  request?: IncomingMessage,
): void {
  if (response.headersSent) {
    if (!response.destroyed) {
      response.end();
    }
    return;
  }
  const message = sanitizePublicErrorMessage(error, extraSecrets);
  const extraHeaders: Record<string, string> = {};
  let status: number;
  let type = 'codex_bridge_error';
  if (error instanceof PayloadTooLargeError) {
    status = 413;
    type = 'invalid_request_error';
    scheduleConnectionTeardown(request, response, extraHeaders);
  } else if (error instanceof RequestTimeoutError) {
    status = 408;
    scheduleConnectionTeardown(request, response, extraHeaders);
  } else if (error instanceof InputError || error instanceof UnsupportedModelError) {
    status = 400;
    type = 'invalid_request_error';
  } else if (error instanceof ModelUnavailableError) {
    status = 503;
  } else if (/timed out/i.test(message)) {
    status = 504;
  } else if (/not authenticated|login|unauthorized/i.test(message)) {
    status = 503;
  } else if (/queue is full/i.test(message)) {
    status = 429;
  } else {
    status = 500;
  }
  sendJson(response, status, { error: { message, type } }, extraHeaders);
}

function scheduleConnectionTeardown(
  request: IncomingMessage | undefined,
  response: ServerResponse,
  extraHeaders: Record<string, string>,
): void {
  if (!request || request.complete) {
    extraHeaders.Connection = 'close';
    return;
  }
  request.resume();
  response.once('finish', () => {
    const socket = request.socket;
    if (!socket || socket.destroyed) {
      return;
    }
    const closeTimer = setTimeout(() => {
      if (!socket.destroyed) {
        socket.destroy();
      }
    }, 50);
    closeTimer.unref();
    const stopTimer = () => clearTimeout(closeTimer);
    socket.once('close', stopTimer);
    request.once('end', () => {
      stopTimer();
      if (!socket.destroyed) {
        socket.end();
      }
    });
  });
}
