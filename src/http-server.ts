import { randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AppConfig } from './config.js';
import { tokenMatches } from './auth.js';
import {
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
} from './app-server-client.js';
import {
  GenerationCancelledError,
  GenerationQueueFullError,
  GenerationService,
  normalizeReasoningEffort,
  type PreparedGeneration,
} from './generation-service.js';
import { ImageInputError } from './image-input.js';
import { sanitizePublicErrorMessage } from './sanitize.js';
import {
  InputError,
  TranslationQueueFullError,
  TranslationService,
} from './translation-service.js';
import type {
  CodexModel,
  RequestedReasoning,
  ResponseFormatSpec,
  StructuredOutputFormat,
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

interface ValidatedRequestMetadata {
  advisoryParameters: string[];
  responseFormat?: ResponseFormatSpec;
}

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

class UnsupportedMediaTypeError extends Error {
  constructor(message = 'Content-Type must be application/json') {
    super(message);
    this.name = 'UnsupportedMediaTypeError';
  }
}

class ModelNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelNotFoundError';
  }
}

class SseBackpressureError extends Error {
  constructor(message = 'SSE client is too slow') {
    super(message);
    this.name = 'SseBackpressureError';
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const LOOPBACK_HOST_PATTERN = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/i;
const MAX_TRANSLATE_BODY_LIMIT_BYTES = 1_048_576;
const SCHEMA_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_JSON_SCHEMA_BYTES = 65_536;
const MAX_JSON_SCHEMA_DEPTH = 16;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function createHttpServer(
  config: AppConfig,
  localToken: string | null,
  client: StatusProvider,
  translations: TranslationService,
  generations: GenerationService,
): http.Server {
  const extraSecrets = localToken ? [localToken] : [];
  const maxConcurrentBodyReads = Math.max(4, config.maxConcurrentGenerations * 2);
  let activeBodyReads = 0;
  let activeTranslateBodyReads = 0;

  const server = http.createServer((request, response) => {
    void route(request, response).catch((error) =>
      sendError(response, error, extraSecrets, request),
    );
  });
  server.requestTimeout = config.requestTimeoutMs + 10_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  return server;

  async function readBoundedObject(
    request: IncomingMessage,
    limit: number,
    timeoutMs: number,
    pool: 'generation' | 'translate' = 'generation',
  ): Promise<JsonObject> {
    if (pool === 'translate') {
      if (activeTranslateBodyReads >= maxConcurrentBodyReads) {
        throw new TranslationQueueFullError();
      }
      activeTranslateBodyReads += 1;
      try {
        return await readObject(request, limit, timeoutMs);
      } finally {
        activeTranslateBodyReads = Math.max(0, activeTranslateBodyReads - 1);
      }
    }
    if (activeBodyReads >= maxConcurrentBodyReads) {
      throw new GenerationQueueFullError();
    }
    activeBodyReads += 1;
    try {
      return await readObject(request, limit, timeoutMs);
    } finally {
      activeBodyReads = Math.max(0, activeBodyReads - 1);
    }
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const hostHeaders = getHeaderValues(request, 'host');
    if (hostHeaders.length !== 1 || !isAllowedLoopbackHost(hostHeaders[0])) {
      const extraHeaders: Record<string, string> = {};
      if (!request.complete) {
        scheduleConnectionTeardown(request, response, extraHeaders, false);
      }
      sendJson(
        response,
        403,
        {
          error: {
            message: 'Forbidden Host header',
            type: 'forbidden_error',
            param: null,
            code: 'forbidden_host',
          },
        },
        extraHeaders,
      );
      return;
    }
    const originHeaders = getHeaderValues(request, 'origin');
    if (
      originHeaders.length > 1 ||
      (originHeaders.length === 1 && !isAllowedLoopbackOrigin(originHeaders[0]))
    ) {
      const extraHeaders: Record<string, string> = {};
      if (!request.complete) {
        scheduleConnectionTeardown(request, response, extraHeaders, false);
      }
      sendJson(
        response,
        403,
        {
          error: {
            message: 'Forbidden Origin header',
            type: 'forbidden_error',
            param: null,
            code: 'forbidden_origin',
          },
        },
        extraHeaders,
      );
      return;
    }
    const secFetchSite = request.headers['sec-fetch-site'];
    if (
      originHeaders.length === 0 &&
      typeof secFetchSite === 'string' &&
      secFetchSite.split(',').some((value) => value.trim().toLowerCase() === 'cross-site')
    ) {
      const extraHeaders: Record<string, string> = {};
      if (!request.complete) {
        scheduleConnectionTeardown(request, response, extraHeaders, false);
      }
      sendJson(
        response,
        403,
        {
          error: {
            message: 'Cross-site browser requests are forbidden',
            type: 'forbidden_error',
            param: null,
            code: 'cross_site_forbidden',
          },
        },
        extraHeaders,
      );
      return;
    }

    const method = request.method ?? 'GET';
    const pathname = parseRequestPathname(request.url);

    if (method === 'GET' && pathname === '/') {
      sendJson(response, 200, {
        name: 'Codex Bridge',
        compatibility: 'OpenAI-compatible text-output and vision-input subset',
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

    const authHeaders = getHeaderValues(request, 'authorization');
    if (
      (localToken !== null && authHeaders.length > 1) ||
      !tokenMatches(localToken, authHeaders[0])
    ) {
      const extraHeaders: Record<string, string> = { 'WWW-Authenticate': 'Bearer' };
      if (!request.complete) {
        scheduleConnectionTeardown(request, response, extraHeaders, false);
      }
      sendJson(
        response,
        401,
        {
          error: {
            message: 'Missing or invalid local bearer token',
            type: 'authentication_error',
            param: null,
            code: 'invalid_api_key',
          },
        },
        extraHeaders,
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
        throw new ModelNotFoundError(
          new UnsupportedModelError(
            formatFieldName(requestedId),
            models.map((entry) => entry.id),
          ).message,
        );
      }
      sendJson(response, 200, toModelResponse(model));
      return;
    }

    if (method === 'POST' && (pathname === '/translate' || pathname === '/v1/translate')) {
      validateJsonContentType(request);
      const body = (await readBoundedObject(
        request,
        Math.min(config.bodyLimitBytes, MAX_TRANSLATE_BODY_LIMIT_BYTES),
        config.requestTimeoutMs,
        'translate',
      )) as unknown as TranslationRequest;
      const abortController = requestAbortController(request, response);
      const result = await translations.translate(body, abortController.signal);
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
      validateJsonContentType(request);
      const body = await readBoundedObject(request, config.bodyLimitBytes, config.requestTimeoutMs);
      const { advisoryParameters, responseFormat } = validateChatRequest(body);
      const reasoning = parseChatReasoning(body);
      const abortController = requestAbortController(request, response);
      const prepared = await generations.prepareChat(body.messages, body.model, reasoning, {
        signal: abortController.signal,
        ...(responseFormat !== undefined ? { responseFormat } : {}),
      });
      if (body.stream === true) {
        await streamChatCompletion(
          response,
          config,
          generations,
          prepared,
          advisoryParameters,
          body,
          extraSecrets,
          abortController,
        );
      } else {
        const result = await generations.generate(prepared, { signal: abortController.signal });
        setBridgeResponseHeaders(response, advisoryParameters, prepared);
        sendChatCompletion(
          response,
          result.content,
          result.model,
          result.usage,
          result.moderated === true,
        );
      }
      return;
    }

    if (method === 'POST' && pathname === '/v1/responses') {
      validateJsonContentType(request);
      const body = await readBoundedObject(request, config.bodyLimitBytes, config.requestTimeoutMs);
      const { advisoryParameters, responseFormat } = validateResponsesRequest(body);
      const reasoning = parseResponsesReasoning(body);
      const abortController = requestAbortController(request, response);
      const prepared = await generations.prepareResponse(
        body.input,
        body.instructions,
        body.model,
        reasoning,
        {
          signal: abortController.signal,
          ...(responseFormat !== undefined ? { responseFormat } : {}),
        },
      );
      if (body.stream === true) {
        await streamResponse(
          response,
          config,
          generations,
          prepared,
          advisoryParameters,
          body,
          extraSecrets,
          abortController,
        );
      } else {
        const result = await generations.generate(prepared, { signal: abortController.signal });
        const ids = responseIds();
        setBridgeResponseHeaders(response, advisoryParameters, prepared);
        sendJson(
          response,
          200,
          createResponseObject(
            ids,
            result.model,
            result.content,
            body,
            prepared.reasoningEffort,
            prepared.responseFormat,
            'completed',
            result.usage,
          ),
        );
      }
      return;
    }

    sendJson(response, 404, {
      error: {
        message: 'Route not found',
        type: 'not_found_error',
        param: null,
        code: 'not_found',
      },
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
  let stopError: unknown;
  let hasStopError = false;
  try {
    await stopBackend();
  } catch (error) {
    stopError = error;
    hasStopError = true;
  }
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
  if (hasStopError) {
    throw stopError;
  }
}

function getHeaderValues(request: IncomingMessage, name: string): string[] {
  if (Array.isArray(request.rawHeaders)) {
    const target = name.toLowerCase();
    const values: string[] = [];
    for (let index = 0; index + 1 < request.rawHeaders.length; index += 2) {
      if (request.rawHeaders[index]?.toLowerCase() === target) {
        const value = request.rawHeaders[index + 1];
        if (value !== undefined) {
          values.push(value);
        }
      }
    }
    return values;
  }
  const fallback = request.headers[name.toLowerCase()];
  if (fallback === undefined) {
    return [];
  }
  return Array.isArray(fallback) ? fallback : [fallback];
}

function validateJsonContentType(request: IncomingMessage): void {
  const headers = getHeaderValues(request, 'content-type');
  if (headers.length === 0) {
    return;
  }
  if (headers.length > 1) {
    throw new UnsupportedMediaTypeError();
  }
  const parts = (headers[0] ?? '').split(';');
  const mediaType = parts[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new UnsupportedMediaTypeError();
  }
  let sawCharset = false;
  for (let index = 1; index < parts.length; index += 1) {
    const param = parts[index]?.trim();
    if (!param) {
      continue;
    }
    const equalsIndex = param.indexOf('=');
    if (equalsIndex < 0) {
      continue;
    }
    if (param.slice(0, equalsIndex).trim().toLowerCase() !== 'charset') {
      continue;
    }
    if (sawCharset) {
      throw new UnsupportedMediaTypeError('Content-Type charset parameter must not be duplicated');
    }
    sawCharset = true;
    let value = param.slice(equalsIndex + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).trim();
    }
    if (value.toLowerCase() !== 'utf-8') {
      throw new UnsupportedMediaTypeError('Content-Type charset must be utf-8');
    }
  }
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
  const contentLengthHeaders = getHeaderValues(request, 'content-length');
  if (contentLengthHeaders.length > 1) {
    throw new InputError('Content-Length header is invalid');
  }
  const rawContentLength = contentLengthHeaders[0];
  if (rawContentLength !== undefined) {
    const trimmedLength = rawContentLength.trim();
    if (!/^[0-9]+$/.test(trimmedLength)) {
      throw new InputError('Content-Length header is invalid');
    }
    const contentLength = Number(trimmedLength);
    if (!Number.isSafeInteger(contentLength)) {
      throw new PayloadTooLargeError();
    }
    if (contentLength > limit) {
      throw new PayloadTooLargeError();
    }
  }

  if (request.aborted || (request.destroyed && !request.complete)) {
    throw new GenerationCancelledError('Request body was aborted');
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
      request.off('close', onClose);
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
    const onAborted = () => fail(new GenerationCancelledError('Request body was aborted'));
    const onClose = () => {
      if (!request.complete) {
        fail(new GenerationCancelledError('Request body was aborted'));
      }
    };

    request.on('data', onData);
    request.once('end', onEnd);
    request.once('error', onError);
    request.once('aborted', onAborted);
    request.once('close', onClose);
  });

  let decodedBody: string;
  try {
    decodedBody = UTF8_DECODER.decode(rawBody);
  } catch {
    throw new InputError('Request body must be valid UTF-8');
  }
  try {
    return JSON.parse(decodedBody) as T;
  } catch {
    throw new InputError('Request body must be valid JSON');
  }
}

function validateChatRequest(body: JsonObject): ValidatedRequestMetadata {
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
  if (body.background !== undefined && body.background !== null && body.background !== false) {
    throw new InputError('Background responses are not supported');
  }
  if (
    body.truncation !== undefined &&
    body.truncation !== null &&
    body.truncation !== 'disabled'
  ) {
    throw new InputError('Only truncation="disabled" is supported');
  }
  if (
    body.include !== undefined &&
    body.include !== null &&
    (!Array.isArray(body.include) || body.include.length > 0)
  ) {
    throw new InputError('include is not supported');
  }
  if (
    body.presence_penalty !== undefined &&
    body.presence_penalty !== null &&
    body.presence_penalty !== 0
  ) {
    throw new InputError('presence_penalty is not supported');
  }
  if (
    body.frequency_penalty !== undefined &&
    body.frequency_penalty !== null &&
    body.frequency_penalty !== 0
  ) {
    throw new InputError('frequency_penalty is not supported');
  }
  if (body.logprobs !== undefined && body.logprobs !== null && body.logprobs !== false) {
    throw new InputError('logprobs is not supported');
  }
  if (
    body.stop !== undefined &&
    body.stop !== null &&
    (!Array.isArray(body.stop) || body.stop.length > 0)
  ) {
    throw new InputError('stop is not supported');
  }
  validateUser(body.user);
  validateMetadata(body.metadata);
  rejectPresent(body, [
    'functions',
    'function_call',
    'audio',
    'seed',
    'logit_bias',
    'top_logprobs',
    'verbosity',
    'service_tier',
    'prediction',
    'web_search_options',
    'previous_response_id',
    'conversation',
    'prompt',
    'max_tool_calls',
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
        (options as JsonObject).include_usage !== null &&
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
  const responseFormat = parseResponseFormat(body.response_format);
  return {
    advisoryParameters,
    ...(responseFormat !== undefined ? { responseFormat } : {}),
  };
}

function validateResponsesRequest(body: JsonObject): ValidatedRequestMetadata {
  validateStream(body.stream);
  const advisoryParameters = validateAdvisoryParameters(body, [
    ['max_output_tokens', 'positiveInteger'],
    ['temperature', 'temperature'],
    ['top_p', 'probability'],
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
  if (body.tool_choice !== undefined && body.tool_choice !== null && body.tool_choice !== 'none') {
    throw new InputError('Only tool_choice="none" is supported');
  }
  if (
    body.parallel_tool_calls !== undefined &&
    body.parallel_tool_calls !== null &&
    body.parallel_tool_calls !== false
  ) {
    throw new InputError('parallel_tool_calls is not supported');
  }
  if (
    body.truncation !== undefined &&
    body.truncation !== null &&
    body.truncation !== 'disabled'
  ) {
    throw new InputError('Only truncation="disabled" is supported');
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
  validateUser(body.user);
  validateMetadata(body.metadata);
  if (body.stream_options !== undefined && body.stream_options !== null) {
    throw new InputError('stream_options is not supported on Responses');
  }
  if (
    body.include !== undefined &&
    body.include !== null &&
    (!Array.isArray(body.include) || body.include.length > 0)
  ) {
    throw new InputError('include is not supported');
  }
  rejectPresent(body, [
    'previous_response_id',
    'conversation',
    'prompt',
    'max_tool_calls',
    'service_tier',
    'functions',
    'function_call',
    'audio',
    'seed',
    'logit_bias',
    'top_logprobs',
    'web_search_options',
    'prediction',
  ]);
  let responseFormat: ResponseFormatSpec | undefined;
  if (body.text !== undefined && body.text !== null) {
    const text = body.text;
    if (!text || typeof text !== 'object' || Array.isArray(text)) {
      throw new InputError('text must be an object or null');
    }
    const textObj = text as JsonObject;
    assertOnlyFields(textObj, ['format', 'verbosity'], 'text');
    if (textObj.verbosity !== undefined && textObj.verbosity !== null) {
      throw new InputError('text.verbosity is not supported');
    }
    responseFormat = parseTextFormat(textObj.format);
  }
  return {
    advisoryParameters,
    ...(responseFormat !== undefined ? { responseFormat } : {}),
  };
}

function parseResponseFormat(value: unknown): ResponseFormatSpec | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError('response_format must be an object or null');
  }
  const format = value as JsonObject;
  if (format.type === 'text') {
    assertOnlyFields(format, ['type'], 'response_format');
    return { type: 'text' };
  }
  if (format.type === 'json_object') {
    throw new InputError(
      'response_format type="json_object" is not supported; use type="json_schema" instead',
    );
  }
  if (format.type === 'json_schema') {
    assertOnlyFields(format, ['type', 'json_schema'], 'response_format');
    const jsonSchema = format.json_schema;
    if (!jsonSchema || typeof jsonSchema !== 'object' || Array.isArray(jsonSchema)) {
      throw new InputError('response_format.json_schema must be an object');
    }
    const spec = jsonSchema as JsonObject;
    assertOnlyFields(spec, ['name', 'schema', 'strict', 'description'], 'response_format.json_schema');
    return parseJsonSchemaSpec(spec, 'response_format.json_schema');
  }
  throw new InputError('response_format.type must be "text" or "json_schema"');
}

function parseTextFormat(value: unknown): ResponseFormatSpec | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError('text.format must be an object or null');
  }
  const format = value as JsonObject;
  if (format.type === 'text') {
    assertOnlyFields(format, ['type'], 'text.format');
    return { type: 'text' };
  }
  if (format.type === 'json_object') {
    throw new InputError(
      'text.format type="json_object" is not supported; use type="json_schema" instead',
    );
  }
  if (format.type === 'json_schema') {
    assertOnlyFields(format, ['type', 'name', 'schema', 'strict', 'description'], 'text.format');
    return parseJsonSchemaSpec(format, 'text.format');
  }
  throw new InputError('text.format.type must be "text" or "json_schema"');
}

function parseJsonSchemaSpec(raw: JsonObject, field: string): StructuredOutputFormat {
  if (typeof raw.name !== 'string' || !SCHEMA_NAME_PATTERN.test(raw.name)) {
    throw new InputError(
      field + '.name must contain 1-64 ASCII letters, digits, underscores, or hyphens',
    );
  }
  const schema = raw.schema;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new InputError(field + '.schema must be a JSON Schema object');
  }
  validateJsonSchemaBounds(
    schema as Record<string, unknown>,
    MAX_JSON_SCHEMA_DEPTH,
    MAX_JSON_SCHEMA_BYTES,
    field + '.schema',
  );
  if (Buffer.byteLength(JSON.stringify(schema), 'utf8') > MAX_JSON_SCHEMA_BYTES) {
    throw new InputError(
      field + '.schema exceeds the ' + MAX_JSON_SCHEMA_BYTES + ' byte size limit',
    );
  }
  if (raw.strict === false) {
    throw new InputError(
      field + '.strict=false is not supported; Codex App Server enforces strict JSON schema output',
    );
  }
  if (raw.strict !== undefined && raw.strict !== null && raw.strict !== true) {
    throw new InputError(field + '.strict must be true or null');
  }
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== 'string' || raw.description.length > 1024) {
      throw new InputError(
        field + '.description must be a string of at most 1024 characters or null',
      );
    }
  }
  return {
    type: 'json_schema',
    name: raw.name,
    schema: schema as Record<string, unknown>,
    strict: true,
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
  };
}

function validateJsonSchemaBounds(
  root: Record<string, unknown>,
  maxDepth: number,
  maxBytes: number,
  field: string,
): void {
  const stack: Array<{ node: object; depth: number }> = [{ node: root, depth: 1 }];
  let minBytes = 2;

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }
    if (Array.isArray(current.node)) {
      for (const child of current.node) {
        if (typeof child === 'string') {
          minBytes += child.length + 2;
        } else if (child !== null && typeof child === 'object') {
          if (current.depth + 1 > maxDepth) {
            throw new InputError(field + ' exceeds the maximum nesting depth of ' + maxDepth);
          }
          minBytes += 2;
          stack.push({ node: child, depth: current.depth + 1 });
        } else {
          minBytes += 1;
        }
        if (minBytes > maxBytes) {
          throw new InputError(field + ' exceeds the ' + maxBytes + ' byte size limit');
        }
      }
      continue;
    }

    const record = current.node as Record<string, unknown>;
    for (const key in record) {
      if (!Object.hasOwn(record, key)) {
        continue;
      }
      const child = record[key];
      if (child === undefined) {
        continue;
      }
      if (
        (key === '$ref' || key === '$dynamicRef' || key === '$recursiveRef') &&
        typeof child === 'string' &&
        !child.startsWith('#')
      ) {
        throw new InputError(field + ' only supports local "#" ' + key + ' references');
      }
      minBytes += key.length + 3;
      if (typeof child === 'string') {
        minBytes += child.length + 2;
      } else if (child !== null && typeof child === 'object') {
        if (current.depth + 1 > maxDepth) {
          throw new InputError(field + ' exceeds the maximum nesting depth of ' + maxDepth);
        }
        minBytes += 2;
        stack.push({ node: child, depth: current.depth + 1 });
      } else {
        minBytes += 1;
      }
      if (minBytes > maxBytes) {
        throw new InputError(field + ' exceeds the ' + maxBytes + ' byte size limit');
      }
    }
  }
}

function assertOnlyFields(
  value: JsonObject,
  allowedFields: readonly string[],
  field: string,
): void {
  const allowed = new Set(allowedFields);
  const unsupported = Object.keys(value).find((key) => !allowed.has(key));
  if (unsupported) {
    throw new InputError(field + '.' + formatFieldName(unsupported) + ' is not supported');
  }
}

function formatFieldName(name: string): string {
  return name.length > 64 ? name.slice(0, 61) + '...' : name;
}

function validateStream(value: unknown): void {
  if (value !== undefined && value !== null && typeof value !== 'boolean') {
    throw new InputError('stream must be a boolean or null');
  }
}

function validateUser(value: unknown): void {
  if (value === undefined || value === null) {
    return;
  }
  if (typeof value !== 'string' || value.length > 256) {
    throw new InputError('user must be a string of at most 256 characters or null');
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
    throw new InputError('reasoning.' + formatFieldName(unsupported) + ' is not supported');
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

function setImageHeaders(response: ServerResponse, prepared: PreparedGeneration): void {
  if (prepared.imageDetailFallback) {
    response.setHeader('X-Codex-Bridge-Image-Detail-Fallback', prepared.imageDetailFallback);
  }
}

function setBridgeResponseHeaders(
  response: ServerResponse,
  advisoryParameters: string[],
  prepared: PreparedGeneration,
): void {
  setAdvisoryParametersHeader(response, advisoryParameters);
  setReasoningHeaders(response, prepared);
  setImageHeaders(response, prepared);
}

function sendChatCompletion(
  response: ServerResponse,
  content: string,
  model: string,
  usage: TokenUsage | null,
  moderated = false,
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
        finish_reason: moderated ? 'content_filter' : 'stop',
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
  response: ServerResponse,
  config: AppConfig,
  generations: GenerationService,
  prepared: PreparedGeneration,
  advisoryParameters: string[],
  requestBody: JsonObject,
  extraSecrets: readonly string[],
  abortController: AbortController,
): Promise<void> {
  const id = 'chatcmpl-' + randomUUID();
  const created = Math.floor(Date.now() / 1000);
  const includeUsage =
    (requestBody.stream_options as JsonObject | undefined)?.include_usage === true;
  const maxBufferedBytes = sseMaxBufferedBytes(config);
  let streamed = '';
  try {
    const result = await generations.generate(prepared, {
      signal: abortController.signal,
      onReady: async () => {
        setBridgeResponseHeaders(response, advisoryParameters, prepared);
        startSse(response);
        await writeChatChunkAsync(
          response,
          id,
          created,
          prepared.model.id,
          { role: 'assistant', content: '' },
          null,
          includeUsage,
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
          includeUsage,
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
        includeUsage,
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
      result.moderated === true ? 'content_filter' : 'stop',
      includeUsage,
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
    if (
      !response.destroyed &&
      !response.writableEnded &&
      !abortController.signal.aborted &&
      !(error instanceof SseBackpressureError)
    ) {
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
  includeUsage: boolean,
): JsonObject {
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
    ...(includeUsage ? { usage: null } : {}),
  };
}

function writeChatChunk(
  response: ServerResponse,
  id: string,
  created: number,
  model: string,
  delta: JsonObject,
  finishReason: string | null,
  includeUsage: boolean,
  maxBufferedBytes: number,
): void {
  writeSseData(
    response,
    chatChunkPayload(id, created, model, delta, finishReason, includeUsage),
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
  includeUsage: boolean,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  await writeSseDataAsync(
    response,
    chatChunkPayload(id, created, model, delta, finishReason, includeUsage),
    signal,
    timeoutMs,
  );
}

async function streamResponse(
  response: ServerResponse,
  config: AppConfig,
  generations: GenerationService,
  prepared: PreparedGeneration,
  advisoryParameters: string[],
  requestBody: JsonObject,
  extraSecrets: readonly string[],
  abortController: AbortController,
): Promise<void> {
  const ids = responseIds();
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
        setBridgeResponseHeaders(response, advisoryParameters, prepared);
        startSse(response);
        await eventAsync('response.created', {
          response: createResponseObject(
            ids,
            prepared.model.id,
            '',
            requestBody,
            prepared.reasoningEffort,
            prepared.responseFormat,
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
            prepared.responseFormat,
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
        prepared.responseFormat,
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
    if (
      !response.destroyed &&
      !response.writableEnded &&
      !abortController.signal.aborted &&
      !(error instanceof SseBackpressureError)
    ) {
      try {
        const message = sanitizePublicErrorMessage(error, extraSecrets);
        const code = streamErrorCode(error, message);
        eventBestEffort('error', {
          code,
          message,
          param: null,
        });
        eventBestEffort('response.failed', {
          response: createFailedResponse(
            ids,
            prepared.model.id,
            requestBody,
            prepared.reasoningEffort,
            prepared.responseFormat,
            code,
            message,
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

function toResponseTextFormat(responseFormat: ResponseFormatSpec | undefined): JsonObject {
  if (responseFormat?.type === 'json_schema') {
    return {
      type: 'json_schema',
      name: responseFormat.name,
      schema: responseFormat.schema,
      strict: true,
      ...(responseFormat.description !== undefined
        ? { description: responseFormat.description }
        : {}),
    };
  }
  return { type: 'text' };
}

function createResponseObject(
  ids: ResponseIds,
  model: string,
  content: string,
  requestBody: JsonObject,
  reasoningEffort: string,
  responseFormat: ResponseFormatSpec | undefined,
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
    text: { format: toResponseTextFormat(responseFormat) },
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
  responseFormat: ResponseFormatSpec | undefined,
  code: string,
  message: string,
): JsonObject {
  return {
    ...createResponseObject(
      ids,
      model,
      '',
      requestBody,
      reasoningEffort,
      responseFormat,
      'in_progress',
      null,
    ),
    status: 'failed',
    completed_at: Math.floor(Date.now() / 1000),
    error: { code, message },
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
  const abortRequest = () => {
    if (!controller.signal.aborted) {
      controller.abort(new GenerationCancelledError('Codex Bridge request was cancelled'));
    }
  };
  if (
    request.aborted ||
    (!response.writableEnded &&
      (response.closed || response.destroyed || request.socket?.destroyed === true))
  ) {
    abortRequest();
    return controller;
  }
  request.once('aborted', abortRequest);
  response.once('close', () => {
    if (!response.writableEnded) {
      abortRequest();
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
      throw new SseBackpressureError();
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
    return Promise.reject(new GenerationCancelledError('Codex generation was cancelled'));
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
        reject(new GenerationCancelledError('Codex generation was cancelled'));
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onAbort = () => {
      cleanup();
      reject(new GenerationCancelledError('Codex generation was cancelled'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new SseBackpressureError());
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

function streamErrorCode(error: unknown, message: string): string {
  if (error instanceof CodexContextLengthError) {
    return 'context_length_exceeded';
  }
  if (error instanceof CodexPolicyError) {
    return 'content_filter';
  }
  if (
    error instanceof GenerationQueueFullError ||
    error instanceof TranslationQueueFullError ||
    error instanceof CodexRateLimitError
  ) {
    return 'rate_limit_exceeded';
  }
  if (
    error instanceof CodexAuthenticationError ||
    error instanceof ModelUnavailableError
  ) {
    return 'service_unavailable';
  }
  if (error instanceof CodexUpstreamError) {
    return 'upstream_error';
  }
  if (
    error instanceof CodexTurnTimeoutError ||
    error instanceof CodexRequestTimeoutError
  ) {
    return 'timeout';
  }
  if (error instanceof CodexCancelledError || error instanceof GenerationCancelledError) {
    return 'request_cancelled';
  }
  if (error instanceof CodexProtocolError) {
    return 'protocol_error';
  }
  if (/timed out/i.test(message)) {
    return 'timeout';
  }
  if (/not authenticated|login|unauthorized/i.test(message)) {
    return 'service_unavailable';
  }
  if (/queue is full/i.test(message)) {
    return 'rate_limit_exceeded';
  }
  return 'codex_bridge_error';
}

function streamErrorBody(error: unknown, extraSecrets: readonly string[]): JsonObject {
  const message = sanitizePublicErrorMessage(error, extraSecrets);
  const code = streamErrorCode(error, message);
  return {
    message,
    type:
      code === 'context_length_exceeded' || code === 'content_filter'
        ? 'invalid_request_error'
        : 'codex_bridge_error',
    param: null,
    code,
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
  let type: 'invalid_request_error' | 'codex_bridge_error' = 'codex_bridge_error';
  let code: string;

  if (error instanceof UnsupportedMediaTypeError) {
    status = 415;
    type = 'invalid_request_error';
    code = 'unsupported_media_type';
    if (request && !request.complete) {
      scheduleConnectionTeardown(request, response, extraHeaders, false);
    }
  } else if (error instanceof PayloadTooLargeError) {
    status = 413;
    type = 'invalid_request_error';
    code = 'request_too_large';
    scheduleConnectionTeardown(request, response, extraHeaders);
  } else if (error instanceof RequestTimeoutError) {
    status = 408;
    type = 'codex_bridge_error';
    code = 'request_timeout';
    scheduleConnectionTeardown(request, response, extraHeaders, false);
  } else if (error instanceof ImageInputError) {
    status = error.statusCode;
    type = error.statusCode >= 500 ? 'codex_bridge_error' : 'invalid_request_error';
    code = error.code;
  } else if (error instanceof ModelNotFoundError) {
    status = 404;
    type = 'invalid_request_error';
    code = 'model_not_found';
  } else if (error instanceof CodexContextLengthError) {
    status = 400;
    type = 'invalid_request_error';
    code = 'context_length_exceeded';
  } else if (error instanceof CodexPolicyError) {
    status = 400;
    type = 'invalid_request_error';
    code = 'content_filter';
  } else if (error instanceof InputError || error instanceof UnsupportedModelError) {
    status = 400;
    type = 'invalid_request_error';
    code = 'invalid_request_error';
  } else if (
    error instanceof GenerationQueueFullError ||
    error instanceof TranslationQueueFullError ||
    error instanceof CodexRateLimitError
  ) {
    status = 429;
    type = 'codex_bridge_error';
    code = 'rate_limit_exceeded';
    if (
      (error instanceof GenerationQueueFullError ||
        error instanceof TranslationQueueFullError) &&
      request &&
      !request.complete
    ) {
      scheduleConnectionTeardown(request, response, extraHeaders, false);
    }
  } else if (
    error instanceof CodexAuthenticationError ||
    error instanceof ModelUnavailableError
  ) {
    status = 503;
    type = 'codex_bridge_error';
    code = 'service_unavailable';
  } else if (error instanceof CodexUpstreamError) {
    status = error.httpStatusCode === 503 ? 503 : 502;
    type = 'codex_bridge_error';
    code = 'upstream_error';
  } else if (
    error instanceof CodexTurnTimeoutError ||
    error instanceof CodexRequestTimeoutError
  ) {
    status = 504;
    type = 'codex_bridge_error';
    code = 'timeout';
  } else if (error instanceof CodexCancelledError || error instanceof GenerationCancelledError) {
    status = 499;
    type = 'codex_bridge_error';
    code = 'request_cancelled';
  } else if (error instanceof CodexProtocolError) {
    status = 502;
    type = 'codex_bridge_error';
    code = 'protocol_error';
  } else if (/timed out/i.test(message)) {
    status = 504;
    type = 'codex_bridge_error';
    code = 'timeout';
  } else if (/not authenticated|login|unauthorized/i.test(message)) {
    status = 503;
    type = 'codex_bridge_error';
    code = 'service_unavailable';
  } else if (/queue is full/i.test(message)) {
    status = 429;
    type = 'codex_bridge_error';
    code = 'rate_limit_exceeded';
  } else {
    status = 500;
    type = 'codex_bridge_error';
    code = 'internal_error';
  }
  sendJson(
    response,
    status,
    { error: { message, type, param: null, code } },
    extraHeaders,
  );
}

function scheduleConnectionTeardown(
  request: IncomingMessage | undefined,
  response: ServerResponse,
  extraHeaders: Record<string, string>,
  drainBody = true,
): void {
  extraHeaders.Connection = 'close';
  if (!request || request.complete) {
    return;
  }
  if (drainBody) {
    request.resume();
  }
  const socket = request.socket;
  if (socket && !socket.destroyed && typeof socket.destroySoon === 'function') {
    // Prevent Node's resOnFinish -> socket.destroySoon() from destroying the socket
    // immediately while unread request bytes remain (which triggers TCP RST on Windows
    // and drops the error response before the client reads it).
    const originalDestroySoon = socket.destroySoon;
    let restored = false;
    const restoreDestroySoon = () => {
      if (restored) {
        return;
      }
      restored = true;
      socket.destroySoon = originalDestroySoon;
    };
    response.once('close', restoreDestroySoon);
    socket.destroySoon = () => {
      restoreDestroySoon();
      if (!socket.destroyed && !socket.writableEnded) {
        socket.end();
      }
    };
  }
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
    socket.once('close', () => clearTimeout(closeTimer));
    if (request.complete || !drainBody) {
      socket.end();
      return;
    }
    request.once('end', () => {
      if (!socket.destroyed) {
        socket.end();
      }
    });
  });
}
