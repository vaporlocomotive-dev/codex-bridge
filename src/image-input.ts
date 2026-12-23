import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { createInflate } from 'node:zlib';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_CONCURRENT_REMOTE_FETCHES = 2;
const MAX_REDIRECTS = 3;
const MAX_DIMENSION = 8_192;
const MAX_PIXELS = 20_000_000;
const MAX_PNG_CHUNKS = 4_096;
const MAX_PNG_RAW_BYTES = 84 * 1024 * 1024;
const MAX_PNG_METADATA_INFLATE_BYTES = 1 * 1024 * 1024;
const MAX_PNG_TOTAL_METADATA_INFLATE_BYTES = 2 * 1024 * 1024;
const MAX_JPEG_SCANS = 64;
const MAX_DATA_URL_HEADER_LENGTH = 64;
// RFC 4648 canonical base64 trailing-bit masks:
// - Ending in "==" encodes 1 final byte (4 trailing bits must be 0).
// - Ending in "=" encodes 2 final bytes (2 trailing bits must be 0).
const BASE64_TWO_PAD_CHARS = 'AQgw';
const BASE64_ONE_PAD_CHARS = 'AEIMQUYcgkosw048';
const REQUEST_HEADERS = Object.freeze({
  Accept: 'image/png, image/jpeg, image/webp, image/gif',
  'Accept-Encoding': 'identity',
  Connection: 'close',
  'User-Agent': 'Codex-Bridge/image-input',
});
const ALLOWED_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CRC32_TABLE = createCrc32Table();

export interface ImageResolutionOptions {
  maxBytes: number;
  signal?: AbortSignal;
  field: string;
}

export interface ResolvedImageInput {
  dataUrl: string;
  byteLength: number;
}

export interface ImageInputResolver {
  resolve(
    reference: string,
    options: ImageResolutionOptions,
  ): Promise<ResolvedImageInput>;
}

export type ImageInputErrorCode =
  | 'aborted'
  | 'animated_image'
  | 'download_failed'
  | 'image_too_large'
  | 'invalid_image'
  | 'invalid_reference'
  | 'redirect_failed'
  | 'timeout'
  | 'unsafe_address'
  | 'unsupported_media_type';

export class ImageInputError extends Error {
  readonly code: ImageInputErrorCode;
  readonly statusCode: 400 | 413 | 502 | 504;

  constructor(
    message: string,
    code: ImageInputErrorCode,
    statusCode: 400 | 413 | 502 | 504,
  ) {
    super(message);
    this.name = code === 'aborted' ? 'AbortError' : 'ImageInputError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ResolvedImageAddress {
  address: string;
  family: 4 | 6;
}

export interface ImageTransportRequest {
  address: ResolvedImageAddress;
  bodyTimeoutMs?: number;
  headers: Readonly<Record<string, string>>;
  maxBytes: number;
  onResponseStart?: () => void;
  signal: AbortSignal;
  timeoutMs: number;
  url: URL;
}

export interface ImageTransportResponse {
  body: Buffer;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  statusCode: number;
}

export interface ImageInputResolverDependencies {
  lookup(
    hostname: string,
    options: { signal: AbortSignal },
  ): Promise<readonly ResolvedImageAddress[]>;
  request(request: ImageTransportRequest): Promise<ImageTransportResponse>;
}

export interface SafeImageInputResolverOptions {
  maxConcurrentRemoteFetches?: number;
  timeoutMs?: number;
}

interface InspectedImage {
  height: number;
  mimeType: 'image/gif' | 'image/jpeg' | 'image/png' | 'image/webp';
  width: number;
}

type TransportFailureKind =
  | 'aborted'
  | 'connect'
  | 'connect_timeout'
  | 'network'
  | 'timeout'
  | 'too_large';

class TransportFailure extends Error {
  constructor(readonly kind: TransportFailureKind) {
    super('Image transport failed');
    this.name = 'TransportFailure';
  }
}

interface SemaphoreWaiter {
  grant(): void;
}

class RemoteFetchSemaphore {
  private active = 0;
  private readonly waiters: SemaphoreWaiter[] = [];

  constructor(private readonly limit: number) {}

  acquire(
    deadline: number,
    field: string,
    signal?: AbortSignal,
  ): Promise<() => void> {
    throwIfAborted(signal, field);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw timeoutError(field);
    }

    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve(this.createReleaser());
    }

    return new Promise<() => void>((resolve, reject) => {
      let settled = false;

      const removeWaiter = (): void => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
      };

      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };

      const onAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        removeWaiter();
        cleanup();
        reject(abortedError(field));
      };

      const onTimeout = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        removeWaiter();
        cleanup();
        reject(timeoutError(field));
      };

      const waiter: SemaphoreWaiter = {
        grant: () => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          resolve(this.createReleaser());
        },
      };

      const timer = setTimeout(onTimeout, remaining);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private createReleaser(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next.grant();
      } else {
        this.active = Math.max(0, this.active - 1);
      }
    };
  }
}

export class SafeImageInputResolver implements ImageInputResolver {
  private readonly timeoutMs: number;
  private readonly dependencies: ImageInputResolverDependencies;
  private readonly remoteSemaphore: RemoteFetchSemaphore;

  constructor(
    options: SafeImageInputResolverOptions = {},
    dependencies: Partial<ImageInputResolverDependencies> = {},
  ) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new TypeError('timeoutMs must be a positive integer');
    }
    const maxConcurrentRemoteFetches =
      options.maxConcurrentRemoteFetches ?? MAX_CONCURRENT_REMOTE_FETCHES;
    if (
      !Number.isSafeInteger(maxConcurrentRemoteFetches) ||
      maxConcurrentRemoteFetches < 1
    ) {
      throw new TypeError('maxConcurrentRemoteFetches must be a positive integer');
    }
    this.timeoutMs = timeoutMs;
    this.remoteSemaphore = new RemoteFetchSemaphore(maxConcurrentRemoteFetches);
    this.dependencies = {
      lookup: dependencies.lookup ?? defaultLookup,
      request: dependencies.request ?? defaultRequest,
    };
  }

  async resolve(
    reference: string,
    options: ImageResolutionOptions,
  ): Promise<ResolvedImageInput> {
    const field = normalizeField(options.field);
    validateMaxBytes(options.maxBytes, field);
    throwIfAborted(options.signal, field);
    if (typeof reference !== 'string' || !reference || reference.trim() !== reference) {
      throw inputError(field, 'must be a non-empty image URL or data URL', 'invalid_reference');
    }

    if (/^data:/i.test(reference)) {
      const deadline = Date.now() + this.timeoutMs;
      return this.runTimed(
        (operationSignal) => resolveDataUrl(reference, options.maxBytes, field, operationSignal),
        deadline,
        field,
        options.signal,
      );
    }

    let url: URL;
    try {
      url = new URL(reference);
    } catch {
      throw inputError(field, 'must be a valid image URL or data URL', 'invalid_reference');
    }
    validateRemoteUrl(url, field);
    return this.resolveRemote(url, options.maxBytes, field, options.signal);
  }

  private async resolveRemote(
    initialUrl: URL,
    maxBytes: number,
    field: string,
    signal?: AbortSignal,
  ): Promise<ResolvedImageInput> {
    const deadline = Date.now() + this.timeoutMs;
    let body: Buffer;
    const release = await this.remoteSemaphore.acquire(deadline, field, signal);
    try {
      body = await this.downloadRemoteImage(initialUrl, maxBytes, deadline, field, signal);
    } finally {
      release();
    }

    return this.runTimed(
      async (operationSignal) => {
        const inspected = await inspectImage(body, field, 502, operationSignal);
        throwIfAborted(operationSignal, field);
        return canonicalResult(body, inspected.mimeType);
      },
      deadline,
      field,
      signal,
    );
  }

  private async downloadRemoteImage(
    initialUrl: URL,
    maxBytes: number,
    deadline: number,
    field: string,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    let currentUrl = initialUrl;
    let redirects = 0;

    for (;;) {
      throwIfAborted(signal, field);
      validateRemoteUrl(currentUrl, field);
      const hostname = normalizeHostname(currentUrl.hostname);
      const addresses = await this.resolveAddresses(hostname, deadline, field, signal);
      const response = await this.requestWithFailover(
        addresses,
        currentUrl,
        maxBytes,
        deadline,
        field,
        signal,
      );

      if (REDIRECT_STATUSES.has(response.statusCode)) {
        if (redirects >= MAX_REDIRECTS) {
          throw new ImageInputError(
            field + ' exceeded the image redirect limit',
            'redirect_failed',
            400,
          );
        }
        const location = singleHeaderOrThrow(
          response.headers.location,
          field,
          'redirect_failed',
        )?.trim();
        if (!location) {
          throw new ImageInputError(
            field + ' returned an invalid image redirect',
            'redirect_failed',
            502,
          );
        }
        let redirected: URL;
        try {
          redirected = new URL(location, currentUrl);
        } catch {
          throw new ImageInputError(
            field + ' returned an invalid image redirect',
            'redirect_failed',
            502,
          );
        }
        validateRemoteUrl(redirected, field);
        if (currentUrl.protocol === 'https:' && redirected.protocol !== 'https:') {
          throw new ImageInputError(
            field + ' redirected from HTTPS to an insecure URL',
            'redirect_failed',
            400,
          );
        }
        currentUrl = redirected;
        redirects += 1;
        continue;
      }

      if (response.statusCode !== 200) {
        throw new ImageInputError(
          field + ' could not be downloaded',
          'download_failed',
          502,
        );
      }
      const declaredLength = parseContentLength(response.headers['content-length'], field);
      if (declaredLength !== undefined && declaredLength > maxBytes) {
        throw tooLargeError(field);
      }
      if (response.body.length > maxBytes) {
        throw tooLargeError(field);
      }
      const declaredMime = parseContentType(response.headers['content-type'], field);
      if (
        declaredMime &&
        declaredMime !== 'application/octet-stream' &&
        declaredMime !== 'binary/octet-stream' &&
        !ALLOWED_MIME_TYPES.has(declaredMime)
      ) {
        throw new ImageInputError(
          field + ' returned an unsupported image media type',
          'unsupported_media_type',
          502,
        );
      }
      const contentEncoding = singleHeaderOrThrow(
        response.headers['content-encoding'],
        field,
        'download_failed',
      )?.trim().toLowerCase();
      if (contentEncoding && contentEncoding !== 'identity') {
        throw new ImageInputError(
          field + ' returned an unsupported content encoding',
          'download_failed',
          502,
        );
      }
      return response.body;
    }
  }

  private async requestWithFailover(
    addresses: readonly ResolvedImageAddress[],
    currentUrl: URL,
    maxBytes: number,
    deadline: number,
    field: string,
    signal?: AbortSignal,
  ): Promise<ImageTransportResponse> {
    for (let index = 0; index < addresses.length; index += 1) {
      const address = addresses[index];
      if (!address) {
        continue;
      }
      const now = Date.now();
      const remaining = deadline - now;
      if (remaining <= 0) {
        throw timeoutError(field);
      }
      const hasNext = index < addresses.length - 1;
      const connectTimeoutMs = hasNext
        ? Math.min(remaining, Math.max(2_000, Math.floor(remaining / 2)))
        : remaining;
      try {
        return await this.runTimed(
          (operationSignal, timeoutMs, onResponseStart) =>
            this.dependencies.request({
              address,
              bodyTimeoutMs: hasNext ? Math.max(1, deadline - Date.now()) : undefined,
              headers: REQUEST_HEADERS,
              maxBytes,
              onResponseStart,
              signal: operationSignal,
              timeoutMs,
              url: new URL(currentUrl.href),
            }),
          deadline,
          field,
          signal,
          hasNext,
          hasNext ? connectTimeoutMs : undefined,
        );
      } catch (error) {
        if (
          hasNext &&
          error instanceof TransportFailure &&
          (error.kind === 'connect' || error.kind === 'connect_timeout')
        ) {
          if (error.kind === 'connect_timeout' && Date.now() >= deadline) {
            throw timeoutError(field);
          }
          continue;
        }
        if (error instanceof TransportFailure && error.kind === 'connect_timeout') {
          throw timeoutError(field);
        }
        throw error;
      }
    }
    throw new ImageInputError(field + ' could not be downloaded', 'download_failed', 502);
  }

  private async resolveAddresses(
    hostname: string,
    deadline: number,
    field: string,
    signal?: AbortSignal,
  ): Promise<readonly ResolvedImageAddress[]> {
    const literalFamily = isIP(hostname);
    if (literalFamily === 4 || literalFamily === 6) {
      if (!isPublicImageAddress(hostname)) {
        throw unsafeAddressError(field);
      }
      return [{ address: hostname, family: literalFamily }];
    }
    if (isBlockedHostname(hostname)) {
      throw unsafeAddressError(field);
    }

    const addresses = await this.runTimed(
      (operationSignal) => this.dependencies.lookup(hostname, { signal: operationSignal }),
      deadline,
      field,
      signal,
    );
    if (addresses.length === 0) {
      throw new ImageInputError(field + ' hostname could not be resolved', 'download_failed', 502);
    }
    const validated: ResolvedImageAddress[] = [];
    const seen = new Set<string>();
    for (const candidate of addresses) {
      const actualFamily = isIP(candidate.address);
      if (
        (actualFamily !== 4 && actualFamily !== 6) ||
        actualFamily !== candidate.family ||
        !isPublicImageAddress(candidate.address)
      ) {
        throw unsafeAddressError(field);
      }
      const key = `${candidate.family}:${candidate.address}`;
      if (!seen.has(key)) {
        seen.add(key);
        validated.push({ address: candidate.address, family: candidate.family });
      }
    }
    if (validated.length === 0) {
      throw new ImageInputError(field + ' hostname could not be resolved', 'download_failed', 502);
    }
    return validated;
  }

  private async runTimed<T>(
    operation: (
      signal: AbortSignal,
      timeoutMs: number,
      onResponseStart: () => void,
    ) => Promise<T>,
    deadline: number,
    field: string,
    externalSignal?: AbortSignal,
    allowConnectFailover = false,
    initialTimeoutMs?: number,
  ): Promise<T> {
    throwIfAborted(externalSignal, field);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw timeoutError(field);
    }
    const operationTimeoutMs = initialTimeoutMs === undefined
      ? remaining
      : Math.min(remaining, Math.max(1, initialTimeoutMs));

    const controller = new AbortController();
    let responseStarted = false;
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectCancellation!: (error: ImageInputError) => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
      rejectCancellation = reject;
    });
    void cancellation.catch(() => undefined);

    const abort = () => {
      rejectCancellation(abortedError(field));
      controller.abort();
    };
    externalSignal?.addEventListener('abort', abort, { once: true });

    const onTimeout = (): void => {
      if (settled || timedOut) {
        return;
      }
      timedOut = true;
      rejectCancellation(timeoutError(field));
      controller.abort();
    };
    const armTimer = (timeoutMs: number): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      timer = setTimeout(onTimeout, Math.max(1, timeoutMs));
      timer.unref?.();
    };
    const onResponseStart = (): void => {
      if (settled || timedOut || responseStarted) {
        return;
      }
      responseStarted = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      const remainingDeadline = deadline - Date.now();
      if (remainingDeadline <= 0) {
        timedOut = true;
        rejectCancellation(timeoutError(field));
        controller.abort();
        return;
      }
      armTimer(remainingDeadline);
    };

    let operationPromise: Promise<T>;
    try {
      operationPromise = Promise.resolve(
        operation(controller.signal, operationTimeoutMs, onResponseStart),
      );
    } catch (error) {
      operationPromise = Promise.reject(error);
    }
    void operationPromise.catch(() => undefined);

    if (!responseStarted && !timedOut) {
      armTimer(operationTimeoutMs);
    }

    try {
      return await Promise.race([operationPromise, cancellation]);
    } catch (error) {
      if (externalSignal?.aborted) {
        throw abortedError(field);
      }
      if (timedOut) {
        if (allowConnectFailover && !responseStarted) {
          throw new TransportFailure('connect_timeout');
        }
        throw timeoutError(field);
      }
      if (error instanceof ImageInputError) {
        throw error;
      }
      if (error instanceof TransportFailure) {
        if (error.kind === 'timeout') {
          throw timeoutError(field);
        }
        if (error.kind === 'connect_timeout') {
          if (allowConnectFailover) {
            throw error;
          }
          throw timeoutError(field);
        }
        if (error.kind === 'too_large') {
          throw tooLargeError(field);
        }
        if (error.kind === 'aborted') {
          throw abortedError(field);
        }
        if (error.kind === 'connect' && allowConnectFailover) {
          throw error;
        }
        throw new ImageInputError(field + ' could not be downloaded', 'download_failed', 502);
      }
      if (allowConnectFailover) {
        throw new TransportFailure('connect');
      }
      throw new ImageInputError(field + ' could not be downloaded', 'download_failed', 502);
    } finally {
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      externalSignal?.removeEventListener('abort', abort);
    }
  }
}

export function isPublicImageAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    return isPublicIpv4(address);
  }
  if (family === 6) {
    return isPublicIpv6(address);
  }
  return false;
}

async function resolveDataUrl(
  reference: string,
  maxBytes: number,
  field: string,
  signal?: AbortSignal,
): Promise<ResolvedImageInput> {
  const commaIndex = reference.slice(0, MAX_DATA_URL_HEADER_LENGTH + 1).indexOf(',');
  if (commaIndex < 0) {
    throw inputError(field, 'must be a base64-encoded image data URL', 'invalid_reference');
  }
  const header = reference.slice(0, commaIndex);
  const headerMatch = /^data:([^;,]+);base64$/i.exec(header);
  if (!headerMatch) {
    throw inputError(field, 'must be a base64-encoded image data URL', 'invalid_reference');
  }
  const rawDeclaredMime = headerMatch[1]?.toLowerCase();
  const declaredMime = rawDeclaredMime === 'image/jpg' ? 'image/jpeg' : rawDeclaredMime;
  if (!declaredMime || !ALLOWED_MIME_TYPES.has(declaredMime)) {
    throw inputError(field, 'uses an unsupported image media type', 'unsupported_media_type');
  }

  const encoded = reference.slice(commaIndex + 1);
  if (!encoded) {
    throw inputError(field, 'contains invalid base64 image data', 'invalid_reference');
  }
  const maxEncodedLength = Math.ceil(maxBytes / 3) * 4;
  if (encoded.length > maxEncodedLength) {
    throw tooLargeError(field);
  }
  if (!isCanonicalBase64(encoded)) {
    throw inputError(field, 'contains invalid base64 image data', 'invalid_reference');
  }
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  const decodedLength = (encoded.length / 4) * 3 - padding;
  if (decodedLength > maxBytes) {
    throw tooLargeError(field);
  }
  throwIfAborted(signal, field);
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== decodedLength) {
    throw inputError(field, 'contains invalid base64 image data', 'invalid_reference');
  }
  const inspected = await inspectImage(bytes, field, 400, signal);
  throwIfAborted(signal, field);
  return {
    dataUrl: `data:${inspected.mimeType};base64,${encoded}`,
    byteLength: bytes.length,
  };
}

function isCanonicalBase64(encoded: string): boolean {
  const length = encoded.length;
  if (length === 0 || length % 4 !== 0) {
    return false;
  }
  let dataEnd = length;
  if (encoded.charCodeAt(length - 1) === 0x3d) {
    dataEnd -= 1;
    if (encoded.charCodeAt(length - 2) === 0x3d) {
      dataEnd -= 1;
      if (!BASE64_TWO_PAD_CHARS.includes(encoded[length - 3] ?? '')) {
        return false;
      }
    } else if (!BASE64_ONE_PAD_CHARS.includes(encoded[length - 2] ?? '')) {
      return false;
    }
  }
  for (let index = 0; index < dataEnd; index += 1) {
    const code = encoded.charCodeAt(index);
    const valid =
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39) ||
      code === 0x2b ||
      code === 0x2f;
    if (!valid) {
      return false;
    }
  }
  return true;
}

function canonicalResult(bytes: Buffer, mimeType: InspectedImage['mimeType']): ResolvedImageInput {
  return {
    dataUrl: 'data:' + mimeType + ';base64,' + bytes.toString('base64'),
    byteLength: bytes.length,
  };
}

async function defaultLookup(
  hostname: string,
  _options: { signal: AbortSignal },
): Promise<readonly ResolvedImageAddress[]> {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results
    .filter(
      (result): result is { address: string; family: 4 | 6 } =>
        result.family === 4 || result.family === 6,
    )
    .map((result) => ({ address: result.address, family: result.family }));
}

async function defaultRequest(options: ImageTransportRequest): Promise<ImageTransportResponse> {
  return new Promise<ImageTransportResponse>((resolve, reject) => {
    const pinnedLookup: LookupFunction = (_hostname, lookupOptions, callback) => {
      if (lookupOptions.all) {
        callback(null, [{ address: options.address.address, family: options.address.family }]);
      } else {
        callback(null, options.address.address, options.address.family);
      }
    };
    const isHttps = options.url.protocol === 'https:';
    const hostname = normalizeHostname(options.url.hostname);
    let settled = false;
    let receivedResponse = false;

    const finish = (error?: Error, response?: ImageTransportResponse): void => {
      if (settled) {
        return;
      }
      settled = true;
      options.signal.removeEventListener('abort', abort);
      if (error) {
        reject(error);
      } else if (response) {
        resolve(response);
      }
    };

    const onSocketTimeout = (): void => {
      request.destroy();
      finish(new TransportFailure(receivedResponse ? 'timeout' : 'connect_timeout'));
    };

    const onResponse = (response: http.IncomingMessage): void => {
      receivedResponse = true;
      options.onResponseStart?.();
      response.once('error', () => finish(new TransportFailure('network')));
      const statusCode = response.statusCode ?? 0;
      const headers = copyHeaders(response.rawHeaders);
      if (statusCode !== 200) {
        response.destroy();
        finish(undefined, { body: Buffer.alloc(0), headers, statusCode });
        return;
      }
      if (options.bodyTimeoutMs !== undefined) {
        request.setTimeout(options.bodyTimeoutMs);
      }
      const rawContentLength = headers['content-length'];
      if (Array.isArray(rawContentLength) && rawContentLength.length > 1) {
        response.destroy();
        finish(new TransportFailure('network'));
        return;
      }
      const singleLength = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
      if (singleLength !== undefined) {
        const trimmed = singleLength.trim();
        if (!/^[0-9]+$/.test(trimmed)) {
          response.destroy();
          finish(new TransportFailure('network'));
          return;
        }
        const parsedLength = Number(trimmed);
        if (!Number.isSafeInteger(parsedLength) || parsedLength > options.maxBytes) {
          response.destroy();
          finish(new TransportFailure('too_large'));
          return;
        }
      }
      if (hasInvalidResponseHeadersForImage(headers)) {
        response.destroy();
        request.destroy();
        finish(undefined, { body: Buffer.alloc(0), headers, statusCode });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer | string) => {
        if (settled) {
          return;
        }
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size > options.maxBytes) {
          response.destroy();
          request.destroy();
          finish(new TransportFailure('too_large'));
          return;
        }
        chunks.push(buffer);
      });
      response.once('end', () => {
        finish(undefined, { body: Buffer.concat(chunks, size), headers, statusCode });
      });
      response.once('close', () => {
        if (!response.complete) {
          finish(new TransportFailure('network'));
        }
      });
      response.once('aborted', () => finish(new TransportFailure('network')));
    };

    const baseRequestOptions: http.RequestOptions = {
      agent: false,
      headers: options.headers,
      lookup: pinnedLookup,
      maxHeaderSize: 16 * 1024,
      method: 'GET',
    };
    const request = isHttps
      ? https.request(
          options.url,
          {
            ...baseRequestOptions,
            rejectUnauthorized: true,
            servername: isIP(hostname) ? undefined : hostname,
          },
          onResponse,
        )
      : http.request(options.url, baseRequestOptions, onResponse);

    const abort = () => {
      request.destroy();
      finish(new TransportFailure('aborted'));
    };
    options.signal.addEventListener('abort', abort, { once: true });
    request.setTimeout(
      receivedResponse && options.bodyTimeoutMs !== undefined
        ? options.bodyTimeoutMs
        : options.timeoutMs,
      onSocketTimeout,
    );
    request.once('error', () => finish(new TransportFailure(receivedResponse ? 'network' : 'connect')));
    if (options.signal.aborted) {
      abort();
      return;
    }
    request.end();
  });
}

function hasInvalidResponseHeadersForImage(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): boolean {
  const rawContentType = headers['content-type'];
  if (Array.isArray(rawContentType) && rawContentType.length > 1) {
    return true;
  }
  const singleType = Array.isArray(rawContentType) ? rawContentType[0] : rawContentType;
  const normalizedType = singleType?.split(';', 1)[0]?.trim().toLowerCase();
  const declaredMime = normalizedType === 'image/jpg' ? 'image/jpeg' : normalizedType;
  if (
    declaredMime &&
    declaredMime !== 'application/octet-stream' &&
    declaredMime !== 'binary/octet-stream' &&
    !ALLOWED_MIME_TYPES.has(declaredMime)
  ) {
    return true;
  }
  const rawEncoding = headers['content-encoding'];
  if (Array.isArray(rawEncoding) && rawEncoding.length > 1) {
    return true;
  }
  const singleEncoding = Array.isArray(rawEncoding) ? rawEncoding[0] : rawEncoding;
  const normalizedEncoding = singleEncoding?.trim().toLowerCase();
  if (normalizedEncoding && normalizedEncoding !== 'identity') {
    return true;
  }
  return false;
}

function copyHeaders(
  rawHeaders: readonly string[],
): Record<string, string | string[] | undefined> {
  const copied = Object.create(null) as Record<string, string | string[] | undefined>;
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]?.toLowerCase();
    const value = rawHeaders[index + 1];
    if (!name || value === undefined) {
      continue;
    }
    const existing = copied[name];
    if (existing === undefined) {
      copied[name] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      copied[name] = [existing, value];
    }
  }
  return copied;
}

async function inspectImage(
  bytes: Buffer,
  field: string,
  statusCode: 400 | 502,
  signal?: AbortSignal,
): Promise<InspectedImage> {
  let inspected: InspectedImage;
  try {
    if (hasBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
      inspected = await inspectPng(bytes, field, statusCode, signal);
    } else if (hasBytes(bytes, 0, [0xff, 0xd8])) {
      inspected = inspectJpeg(bytes, field, statusCode);
    } else if (
      bytes.length >= 6 &&
      (bytes.subarray(0, 6).toString('latin1') === 'GIF87a' ||
        bytes.subarray(0, 6).toString('latin1') === 'GIF89a')
    ) {
      inspected = inspectGif(bytes, field, statusCode);
    } else if (
      bytes.length >= 12 &&
      bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
      bytes.subarray(8, 12).toString('latin1') === 'WEBP'
    ) {
      inspected = inspectWebp(bytes, field, statusCode);
    } else {
      throw invalidImageError(field, statusCode);
    }
  } catch (error) {
    if (error instanceof ImageInputError) {
      throw error;
    }
    throw invalidImageError(field, statusCode);
  }
  validateDimensions(inspected.width, inspected.height, field, statusCode);
  return inspected;
}

interface PngHeader {
  bitDepth: number;
  bitsPerPixel: number;
  colorType: number;
  height: number;
  interlace: 0 | 1;
  width: number;
}

interface PngPass {
  rowBytes: number;
  rows: number;
}

async function inspectPng(
  bytes: Buffer,
  field: string,
  statusCode: 400 | 502,
  signal?: AbortSignal,
): Promise<InspectedImage> {
  let offset = 8;
  let chunkCount = 0;
  let header: PngHeader | undefined;
  let passes: PngPass[] | undefined;
  let expectedRawBytes = 0;
  let sawImageData = false;
  let endedImageData = false;
  let sawEnd = false;
  let sawPalette = false;
  let paletteEntries = 0;
  let compressedBytes = 0;
  let metadataInflatedBytes = 0;
  const imageDataChunks: Buffer[] = [];

  while (offset + 12 <= bytes.length) {
    throwIfAborted(signal, field);
    chunkCount += 1;
    if (chunkCount > MAX_PNG_CHUNKS) {
      throw invalidImageError(field, statusCode);
    }
    const length = bytes.readUInt32BE(offset);
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) {
      throw invalidImageError(field, statusCode);
    }
    const type = bytes.subarray(typeStart, dataStart).toString('latin1');
    validatePngChunkType(type, field, statusCode);
    const expectedCrc = bytes.readUInt32BE(dataEnd);
    if (crc32(bytes, typeStart, dataEnd) !== expectedCrc) {
      throw invalidImageError(field, statusCode);
    }
    if (!header && type !== 'IHDR') {
      throw invalidImageError(field, statusCode);
    }
    if (sawImageData && type !== 'IDAT' && type !== 'IEND') {
      endedImageData = true;
    }

    if (type === 'IHDR') {
      if (header || offset !== 8 || length !== 13) {
        throw invalidImageError(field, statusCode);
      }
      header = parsePngHeader(bytes.subarray(dataStart, dataEnd), field, statusCode);
      validateDimensions(header.width, header.height, field, statusCode);
      passes = pngPasses(header);
      expectedRawBytes = passes.reduce((sum, pass) => sum + pass.rows * (1 + pass.rowBytes), 0);
      if (!Number.isSafeInteger(expectedRawBytes) || expectedRawBytes > MAX_PNG_RAW_BYTES) {
        throw invalidImageError(field, statusCode);
      }
    } else if (type === 'PLTE') {
      if (!header || sawPalette || sawImageData || length < 3 || length > 768 || length % 3 !== 0) {
        throw invalidImageError(field, statusCode);
      }
      if (header.colorType === 0 || header.colorType === 4) {
        throw invalidImageError(field, statusCode);
      }
      paletteEntries = length / 3;
      if (header.colorType === 3 && paletteEntries > 2 ** header.bitDepth) {
        throw invalidImageError(field, statusCode);
      }
      sawPalette = true;
    } else if (type === 'IDAT') {
      if (!header || endedImageData) {
        throw invalidImageError(field, statusCode);
      }
      sawImageData = true;
      compressedBytes += length;
      imageDataChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') {
      throw animatedImageError(field, statusCode);
    } else if (type === 'iCCP' || type === 'zTXt') {
      metadataInflatedBytes += await validateCompressedPngMetadataChunk(
        bytes.subarray(dataStart, dataEnd),
        metadataInflatedBytes,
        field,
        statusCode,
        signal,
      );
    } else if (type === 'iTXt') {
      metadataInflatedBytes += await validateInternationalTextChunk(
        bytes.subarray(dataStart, dataEnd),
        metadataInflatedBytes,
        field,
        statusCode,
        signal,
      );
    } else if (type === 'IEND') {
      if (!header || !sawImageData || length !== 0 || dataEnd + 4 !== bytes.length) {
        throw invalidImageError(field, statusCode);
      }
      sawEnd = true;
      offset = dataEnd + 4;
      break;
    } else if (isCriticalPngChunk(type)) {
      throw invalidImageError(field, statusCode);
    }
    offset = dataEnd + 4;
  }
  if (
    !header ||
    !passes ||
    !sawImageData ||
    !sawEnd ||
    offset !== bytes.length ||
    compressedBytes < 1 ||
    (header.colorType === 3 && !sawPalette)
  ) {
    throw invalidImageError(field, statusCode);
  }
  await validatePngImageData(
    imageDataChunks,
    compressedBytes,
    passes,
    expectedRawBytes,
    field,
    statusCode,
    signal,
  );
  return { height: header.height, mimeType: 'image/png', width: header.width };
}

function parsePngHeader(
  data: Buffer,
  field: string,
  statusCode: 400 | 502,
): PngHeader {
  const width = data.readUInt32BE(0);
  const height = data.readUInt32BE(4);
  const bitDepth = data[8] ?? -1;
  const colorType = data[9] ?? -1;
  const compression = data[10] ?? -1;
  const filter = data[11] ?? -1;
  const interlace = data[12] ?? -1;
  const validDepths: Readonly<Record<number, readonly number[]>> = {
    0: [1, 2, 4, 8, 16],
    2: [8, 16],
    3: [1, 2, 4, 8],
    4: [8, 16],
    6: [8, 16],
  };
  const channels: Readonly<Record<number, number>> = {
    0: 1,
    2: 3,
    3: 1,
    4: 2,
    6: 4,
  };
  if (
    !validDepths[colorType]?.includes(bitDepth) ||
    compression !== 0 ||
    filter !== 0 ||
    (interlace !== 0 && interlace !== 1)
  ) {
    throw invalidImageError(field, statusCode);
  }
  const channelCount = channels[colorType];
  if (channelCount === undefined) {
    throw invalidImageError(field, statusCode);
  }
  return {
    bitDepth,
    bitsPerPixel: bitDepth * channelCount,
    colorType,
    height,
    interlace,
    width,
  };
}

function validatePngChunkType(
  type: string,
  field: string,
  statusCode: 400 | 502,
): void {
  if (!/^[A-Za-z]{4}$/.test(type) || /[a-z]/.test(type[2] ?? '')) {
    throw invalidImageError(field, statusCode);
  }
}

function isCriticalPngChunk(type: string): boolean {
  const first = type.charCodeAt(0);
  return first >= 0x41 && first <= 0x5a;
}

async function validateCompressedPngMetadataChunk(
  data: Buffer,
  usedMetadataBytes: number,
  field: string,
  statusCode: 400 | 502,
  signal?: AbortSignal,
): Promise<number> {
  const keywordEnd = data.indexOf(0);
  if (keywordEnd < 1 || keywordEnd > 79 || keywordEnd + 2 >= data.length) {
    throw invalidImageError(field, statusCode);
  }
  const compressionMethod = data[keywordEnd + 1];
  if (compressionMethod !== 0) {
    throw invalidImageError(field, statusCode);
  }
  const compressed = data.subarray(keywordEnd + 2);
  return inflatePngMetadata(compressed, usedMetadataBytes, field, statusCode, signal);
}

async function validateInternationalTextChunk(
  data: Buffer,
  usedMetadataBytes: number,
  field: string,
  statusCode: 400 | 502,
  signal?: AbortSignal,
): Promise<number> {
  const keywordEnd = data.indexOf(0);
  if (keywordEnd < 1 || keywordEnd > 79 || keywordEnd + 3 > data.length) {
    throw invalidImageError(field, statusCode);
  }
  const compressionFlag = data[keywordEnd + 1];
  const compressionMethod = data[keywordEnd + 2];
  if (compressionFlag !== 0 && compressionFlag !== 1) {
    throw invalidImageError(field, statusCode);
  }
  if (compressionFlag === 1 && compressionMethod !== 0) {
    throw invalidImageError(field, statusCode);
  }
  const languageEnd = data.indexOf(0, keywordEnd + 3);
  const translatedKeywordEnd = languageEnd < 0 ? -1 : data.indexOf(0, languageEnd + 1);
  if (languageEnd < 0 || translatedKeywordEnd < 0) {
    throw invalidImageError(field, statusCode);
  }
  if (compressionFlag === 0) {
    return 0;
  }
  const payloadStart = translatedKeywordEnd + 1;
  if (payloadStart >= data.length) {
    throw invalidImageError(field, statusCode);
  }
  return inflatePngMetadata(
    data.subarray(payloadStart),
    usedMetadataBytes,
    field,
    statusCode,
    signal,
  );
}

async function inflatePngMetadata(
  compressed: Buffer,
  usedMetadataBytes: number,
  field: string,
  statusCode: 400 | 502,
  signal?: AbortSignal,
): Promise<number> {
  throwIfAborted(signal, field);
  const remainingTotalBudget = MAX_PNG_TOTAL_METADATA_INFLATE_BYTES - usedMetadataBytes;
  const maxOutputBytes = Math.min(MAX_PNG_METADATA_INFLATE_BYTES, remainingTotalBudget);
  if (maxOutputBytes < 0) {
    throw invalidImageError(field, statusCode);
  }
  const source = Readable.from([compressed]);
  const inflater = createInflate({
    chunkSize: 16 * 1024,
    maxOutputLength: Math.max(1, maxOutputBytes),
  });
  let inflatedBytes = 0;

  return new Promise<number>((resolve, reject) => {
    let settled = false;
    const removeAbortListener = () => signal?.removeEventListener('abort', abort);
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      removeAbortListener();
      source.unpipe(inflater);
      source.destroy();
      inflater.destroy();
      reject(error);
    };
    const abort = () => fail(abortedError(field));
    source.once('error', (error) => fail(error));
    inflater.once('error', (error) => fail(error));
    inflater.on('data', (chunk: Buffer) => {
      if (settled) {
        return;
      }
      try {
        throwIfAborted(signal, field);
        inflatedBytes += chunk.length;
        if (inflatedBytes > maxOutputBytes) {
          throw invalidImageError(field, statusCode);
        }
      } catch (error) {
        fail(error instanceof Error ? error : invalidImageError(field, statusCode));
      }
    });
    inflater.once('end', () => {
      if (settled) {
        return;
      }
      if (inflater.bytesWritten !== compressed.length) {
        fail(invalidImageError(field, statusCode));
        return;
      }
      settled = true;
      removeAbortListener();
      resolve(inflatedBytes);
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }
    source.pipe(inflater);
  });
}

function pngPasses(header: PngHeader): PngPass[] {
  if (header.interlace === 0) {
    return [{
      rowBytes: Math.ceil((header.width * header.bitsPerPixel) / 8),
      rows: header.height,
    }];
  }
  const adam7 = [
    [0, 0, 8, 8],
    [4, 0, 8, 8],
    [0, 4, 4, 8],
    [2, 0, 4, 4],
    [0, 2, 2, 4],
    [1, 0, 2, 2],
    [0, 1, 1, 2],
  ] as const;
  const passes: PngPass[] = [];
  for (const [startX, startY, stepX, stepY] of adam7) {
    const columns = pngPassSize(header.width, startX, stepX);
    const rows = pngPassSize(header.height, startY, stepY);
    if (columns > 0 && rows > 0) {
      passes.push({
        rowBytes: Math.ceil((columns * header.bitsPerPixel) / 8),
        rows,
      });
    }
  }
  return passes;
}

function pngPassSize(size: number, start: number, step: number): number {
  return size <= start ? 0 : Math.ceil((size - start) / step);
}

async function validatePngImageData(
  chunks: readonly Buffer[],
  compressedBytes: number,
  passes: readonly PngPass[],
  expectedRawBytes: number,
  field: string,
  statusCode: 400 | 502,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal, field);
  if (!Number.isSafeInteger(expectedRawBytes) || expectedRawBytes > MAX_PNG_RAW_BYTES) {
    throw invalidImageError(field, statusCode);
  }
  const source = Readable.from(chunks);
  const inflater = createInflate({
    chunkSize: 16 * 1024,
    maxOutputLength: expectedRawBytes + 1,
  });
  let passIndex = 0;
  let completedRows = 0;
  let rowBytesRemaining = 0;
  let expectingFilter = true;

  const advancePass = (): void => {
    while (passIndex < passes.length && completedRows === passes[passIndex]?.rows) {
      passIndex += 1;
      completedRows = 0;
    }
  };

  const consume = (chunk: Buffer): void => {
    let offset = 0;
    while (offset < chunk.length) {
      advancePass();
      const pass = passes[passIndex];
      if (!pass) {
        throw invalidImageError(field, statusCode);
      }
      if (expectingFilter) {
        const filter = chunk[offset];
        if (filter === undefined || filter > 4) {
          throw invalidImageError(field, statusCode);
        }
        offset += 1;
        expectingFilter = false;
        rowBytesRemaining = pass.rowBytes;
      } else {
        const consumed = Math.min(rowBytesRemaining, chunk.length - offset);
        offset += consumed;
        rowBytesRemaining -= consumed;
        if (rowBytesRemaining === 0) {
          completedRows += 1;
          expectingFilter = true;
        }
      }
    }
  };

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const removeAbortListener = () => signal?.removeEventListener('abort', abort);
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      removeAbortListener();
      source.unpipe(inflater);
      source.destroy();
      inflater.destroy();
      reject(error);
    };
    const abort = () => fail(abortedError(field));
    source.once('error', (error) => fail(error));
    inflater.once('error', (error) => fail(error));
    inflater.on('data', (chunk: Buffer) => {
      if (settled) {
        return;
      }
      try {
        throwIfAborted(signal, field);
        consume(chunk);
      } catch (error) {
        fail(error instanceof Error ? error : invalidImageError(field, statusCode));
      }
    });
    inflater.once('end', () => {
      if (settled) {
        return;
      }
      try {
        advancePass();
        if (
          passIndex !== passes.length ||
          !expectingFilter ||
          rowBytesRemaining !== 0 ||
          inflater.bytesWritten !== compressedBytes
        ) {
          throw invalidImageError(field, statusCode);
        }
        settled = true;
        removeAbortListener();
        resolve();
      } catch (error) {
        fail(error instanceof Error ? error : invalidImageError(field, statusCode));
      }
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }
    source.pipe(inflater);
  });
}

function inspectJpeg(bytes: Buffer, field: string, statusCode: 400 | 502): InspectedImage {
  let offset = 2;
  let width = 0;
  let height = 0;
  let sawFrame = false;
  let scanCount = 0;
  let sawEnd = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw invalidImageError(field, statusCode);
    }
    const markerStart = offset;
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) {
      throw invalidImageError(field, statusCode);
    }
    const marker = bytes[offset];
    offset += 1;
    if (marker === 0xd9) {
      sawEnd = true;
      if (offset !== bytes.length) {
        throw invalidImageError(field, statusCode);
      }
      break;
    }
    if (marker === 0xd8 || marker === 0x00) {
      throw invalidImageError(field, statusCode);
    }
    if (marker === 0x01 || (marker !== undefined && marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > bytes.length) {
      throw invalidImageError(field, statusCode);
    }
    const segmentLength = bytes.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) {
      throw invalidImageError(field, statusCode);
    }
    const dataStart = offset + 2;
    const dataEnd = offset + segmentLength;
    if (isUnsupportedJpegFrameMarker(marker)) {
      throw invalidImageError(field, statusCode);
    }
    if (isSupportedJpegFrameMarker(marker)) {
      if (segmentLength < 8) {
        throw invalidImageError(field, statusCode);
      }
      const numComponents = bytes[dataStart + 5];
      if (
        (numComponents !== 1 && numComponents !== 3 && numComponents !== 4) ||
        segmentLength !== 8 + 3 * numComponents
      ) {
        throw invalidImageError(field, statusCode);
      }
      const nextHeight = bytes.readUInt16BE(dataStart + 1);
      const nextWidth = bytes.readUInt16BE(dataStart + 3);
      if (sawFrame && (nextWidth !== width || nextHeight !== height)) {
        throw invalidImageError(field, statusCode);
      }
      width = nextWidth;
      height = nextHeight;
      sawFrame = true;
    }
    offset = dataEnd;
    if (marker === 0xda) {
      if (!sawFrame) {
        throw invalidImageError(field, statusCode);
      }
      scanCount += 1;
      if (scanCount > MAX_JPEG_SCANS) {
        throw invalidImageError(field, statusCode);
      }
      let foundMarker = false;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const scanMarkerStart = offset;
        while (offset < bytes.length && bytes[offset] === 0xff) {
          offset += 1;
        }
        if (offset >= bytes.length) {
          throw invalidImageError(field, statusCode);
        }
        const scanMarker = bytes[offset];
        if (scanMarker === 0x00 || scanMarker === 0x01 ||
            (scanMarker !== undefined && scanMarker >= 0xd0 && scanMarker <= 0xd7)) {
          offset += 1;
          continue;
        }
        offset = scanMarkerStart;
        foundMarker = true;
        break;
      }
      if (!foundMarker) {
        throw invalidImageError(field, statusCode);
      }
    } else if (markerStart >= offset) {
      throw invalidImageError(field, statusCode);
    }
  }
  if (!sawFrame || scanCount < 1 || !sawEnd) {
    throw invalidImageError(field, statusCode);
  }
  return { height, mimeType: 'image/jpeg', width };
}

function inspectGif(bytes: Buffer, field: string, statusCode: 400 | 502): InspectedImage {
  if (bytes.length < 14) {
    throw invalidImageError(field, statusCode);
  }
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  const packed = bytes[10] ?? 0;
  let offset = 13;
  if ((packed & 0x80) !== 0) {
    offset += 3 * (1 << ((packed & 0x07) + 1));
  }
  if (offset >= bytes.length) {
    throw invalidImageError(field, statusCode);
  }
  let frames = 0;
  let sawTrailer = false;

  while (offset < bytes.length) {
    const introducer = bytes[offset];
    if (introducer === 0x3b) {
      offset += 1;
      sawTrailer = true;
      break;
    }
    if (introducer === 0x2c) {
      if (offset + 10 > bytes.length) {
        throw invalidImageError(field, statusCode);
      }
      frames += 1;
      if (frames > 1) {
        throw animatedImageError(field, statusCode);
      }
      const frameWidth = bytes.readUInt16LE(offset + 5);
      const frameHeight = bytes.readUInt16LE(offset + 7);
      validateDimensions(frameWidth, frameHeight, field, statusCode);
      const frameLeft = bytes.readUInt16LE(offset + 1);
      const frameTop = bytes.readUInt16LE(offset + 3);
      if (frameLeft + frameWidth > width || frameTop + frameHeight > height) {
        throw invalidImageError(field, statusCode);
      }
      const imagePacked = bytes[offset + 9] ?? 0;
      offset += 10;
      if ((imagePacked & 0x80) !== 0) {
        offset += 3 * (1 << ((imagePacked & 0x07) + 1));
      }
      if (offset >= bytes.length) {
        throw invalidImageError(field, statusCode);
      }
      const lzwMinCodeSize = bytes[offset] ?? -1;
      if (lzwMinCodeSize < 2 || lzwMinCodeSize > 8) {
        throw invalidImageError(field, statusCode);
      }
      offset += 1;
      offset = skipGifSubBlocks(bytes, offset, field, statusCode, true);
      continue;
    }
    if (introducer !== 0x21 || offset + 2 > bytes.length) {
      throw invalidImageError(field, statusCode);
    }
    const label = bytes[offset + 1];
    offset += 2;
    if (label === 0xf9) {
      if (
        offset + 6 > bytes.length ||
        bytes[offset] !== 4 ||
        bytes[offset + 5] !== 0
      ) {
        throw invalidImageError(field, statusCode);
      }
      offset += 6;
      continue;
    }
    if (label === 0x01) {
      throw animatedImageError(field, statusCode);
    }
    if (label === 0xff) {
      if (offset >= bytes.length) {
        throw invalidImageError(field, statusCode);
      }
      const blockLength = bytes[offset] ?? 0;
      offset += 1;
      if (blockLength !== 11 || offset + blockLength > bytes.length) {
        throw invalidImageError(field, statusCode);
      }
      const identifier = bytes.subarray(offset, offset + blockLength).toString('latin1');
      if (identifier === 'NETSCAPE2.0' || identifier === 'ANIMEXTS1.0') {
        throw animatedImageError(field, statusCode);
      }
      offset += blockLength;
      offset = skipGifSubBlocks(bytes, offset, field, statusCode, false);
      continue;
    }
    offset = skipGifSubBlocks(bytes, offset, field, statusCode, false);
  }
  if (!sawTrailer || offset !== bytes.length || frames !== 1) {
    throw invalidImageError(field, statusCode);
  }
  return { height, mimeType: 'image/gif', width };
}

function inspectWebp(bytes: Buffer, field: string, statusCode: 400 | 502): InspectedImage {
  if (bytes.length < 20 || bytes.readUInt32LE(4) + 8 !== bytes.length) {
    throw invalidImageError(field, statusCode);
  }
  let offset = 12;
  let width = 0;
  let height = 0;
  let sawExtended = false;
  let imageChunks = 0;

  while (offset + 8 <= bytes.length) {
    const type = bytes.subarray(offset, offset + 4).toString('latin1');
    const length = bytes.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const hasPadByte = length % 2 === 1;
    const next = dataEnd + (hasPadByte ? 1 : 0);
    if (dataEnd > bytes.length || next > bytes.length) {
      throw invalidImageError(field, statusCode);
    }
    if (hasPadByte && bytes[dataEnd] !== 0x00) {
      throw invalidImageError(field, statusCode);
    }
    if (type === 'ANIM' || type === 'ANMF') {
      throw animatedImageError(field, statusCode);
    }
    if (type === 'VP8X') {
      if (sawExtended || offset !== 12 || length !== 10) {
        throw invalidImageError(field, statusCode);
      }
      sawExtended = true;
      if (((bytes[dataStart] ?? 0) & 0x02) !== 0) {
        throw animatedImageError(field, statusCode);
      }
      width = 1 + readUInt24LE(bytes, dataStart + 4);
      height = 1 + readUInt24LE(bytes, dataStart + 7);
      validateDimensions(width, height, field, statusCode);
    } else if (type === 'VP8 ') {
      if (!sawExtended && offset !== 12) {
        throw invalidImageError(field, statusCode);
      }
      imageChunks += 1;
      if (
        imageChunks > 1 ||
        length < 10 ||
        ((bytes[dataStart] ?? 1) & 0x01) !== 0 ||
        !hasBytes(bytes, dataStart + 3, [0x9d, 0x01, 0x2a])
      ) {
        throw invalidImageError(field, statusCode);
      }
      const frameWidth = bytes.readUInt16LE(dataStart + 6) & 0x3fff;
      const frameHeight = bytes.readUInt16LE(dataStart + 8) & 0x3fff;
      validateDimensions(frameWidth, frameHeight, field, statusCode);
      if (sawExtended && (frameWidth !== width || frameHeight !== height)) {
        throw invalidImageError(field, statusCode);
      }
      if (!sawExtended) {
        width = frameWidth;
        height = frameHeight;
      }
    } else if (type === 'VP8L') {
      if (!sawExtended && offset !== 12) {
        throw invalidImageError(field, statusCode);
      }
      imageChunks += 1;
      if (imageChunks > 1 || length < 5 || bytes[dataStart] !== 0x2f) {
        throw invalidImageError(field, statusCode);
      }
      const bits = bytes.readUInt32LE(dataStart + 1);
      if ((bits >>> 29) !== 0) {
        throw invalidImageError(field, statusCode);
      }
      const frameWidth = (bits & 0x3fff) + 1;
      const frameHeight = ((bits >>> 14) & 0x3fff) + 1;
      validateDimensions(frameWidth, frameHeight, field, statusCode);
      if (sawExtended && (frameWidth !== width || frameHeight !== height)) {
        throw invalidImageError(field, statusCode);
      }
      if (!sawExtended) {
        width = frameWidth;
        height = frameHeight;
      }
    } else if (!sawExtended) {
      throw invalidImageError(field, statusCode);
    }
    offset = next;
  }
  if (offset !== bytes.length || imageChunks !== 1 || width === 0 || height === 0) {
    throw invalidImageError(field, statusCode);
  }
  return { height, mimeType: 'image/webp', width };
}

function isSupportedJpegFrameMarker(marker: number | undefined): boolean {
  return marker === 0xc0 || marker === 0xc1 || marker === 0xc2;
}

function isUnsupportedJpegFrameMarker(marker: number | undefined): boolean {
  return marker !== undefined &&
    marker >= 0xc3 &&
    marker <= 0xcf &&
    marker !== 0xc4 &&
    marker !== 0xc8 &&
    marker !== 0xcc;
}

function skipGifSubBlocks(
  bytes: Buffer,
  initialOffset: number,
  field: string,
  statusCode: 400 | 502,
  requireNonEmpty: boolean,
): number {
  let offset = initialOffset;
  let subBlocks = 0;
  for (;;) {
    if (offset >= bytes.length) {
      throw invalidImageError(field, statusCode);
    }
    const length = bytes[offset] ?? 0;
    offset += 1;
    if (length === 0) {
      if (requireNonEmpty && subBlocks === 0) {
        throw invalidImageError(field, statusCode);
      }
      return offset;
    }
    if (offset + length > bytes.length) {
      throw invalidImageError(field, statusCode);
    }
    subBlocks += 1;
    offset += length;
  }
}

function validateDimensions(
  width: number,
  height: number,
  field: string,
  statusCode: 400 | 502,
): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_DIMENSION ||
    height > MAX_DIMENSION ||
    width * height > MAX_PIXELS
  ) {
    throw new ImageInputError(
      field + ' has unsupported image dimensions',
      'invalid_image',
      statusCode,
    );
  }
}

function readUInt24LE(bytes: Buffer, offset: number): number {
  return (bytes[offset] ?? 0) |
    ((bytes[offset + 1] ?? 0) << 8) |
    ((bytes[offset + 2] ?? 0) << 16);
}

function hasBytes(bytes: Buffer, offset: number, expected: readonly number[]): boolean {
  if (offset < 0 || offset + expected.length > bytes.length) {
    return false;
  }
  return expected.every((value, index) => bytes[offset + index] === value);
}

function createCrc32Table(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
}

function crc32(bytes: Buffer, start: number, end: number): number {
  let value = 0xffffffff;
  for (let offset = start; offset < end; offset += 1) {
    const tableIndex = (value ^ (bytes[offset] ?? 0)) & 0xff;
    value = (CRC32_TABLE[tableIndex] ?? 0) ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function validateRemoteUrl(url: URL, field: string): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw inputError(field, 'must use an HTTP(S) image URL', 'invalid_reference');
  }
  const allowedPort = url.protocol === 'https:' ? '443' : '80';
  if (url.port !== '' && url.port !== allowedPort) {
    throw inputError(field, 'must use a standard HTTP(S) port', 'invalid_reference');
  }
  if (url.username || url.password) {
    throw inputError(field, 'must not contain URL credentials', 'invalid_reference');
  }
  if (url.hash) {
    throw inputError(field, 'must not contain a URL fragment', 'invalid_reference');
  }
  const hostname = normalizeHostname(url.hostname);
  if (!hostname) {
    throw inputError(field, 'must contain a valid hostname', 'invalid_reference');
  }
  if (isBlockedHostname(hostname)) {
    throw unsafeAddressError(field);
  }
  if (isIP(hostname) !== 0 && !isPublicImageAddress(hostname)) {
    throw unsafeAddressError(field);
  }
}

function normalizeHostname(hostname: string): string {
  const unwrapped = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
  const lower = unwrapped.toLowerCase();
  if (!lower) {
    return '';
  }
  if (lower.includes(':')) {
    return isIP(lower) === 6 ? lower : '';
  }
  if (lower.startsWith('.') || lower.includes('..')) {
    return '';
  }
  const stripped = lower.endsWith('.') ? lower.slice(0, -1) : lower;
  if (!stripped || stripped.startsWith('.') || stripped.endsWith('.')) {
    return '';
  }
  return stripped;
}

function isBlockedHostname(hostname: string): boolean {
  return hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === 'local' ||
    hostname.endsWith('.local') ||
    hostname === 'internal' ||
    hostname.endsWith('.internal') ||
    hostname === 'home.arpa' ||
    hostname.endsWith('.home.arpa') ||
    hostname === 'metadata.goog' ||
    hostname.endsWith('.metadata.goog') ||
    hostname === 'instance-data' ||
    hostname.endsWith('.instance-data');
}

function isPublicIpv4(address: string): boolean {
  const octets = address.split('.').map(Number);
  if (
    octets.length !== 4 ||
    octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
  ) {
    return false;
  }
  const [a = 0, b = 0, c = 0] = octets;
  if (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 168 && b === 63 && c === 129 && (octets[3] ?? 0) === 16) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  ) {
    return false;
  }
  if (a === 192) {
    if (b === 0 && (c === 0 || c === 2)) {
      return false;
    }
    if ((b === 31 && c === 196) || (b === 52 && c === 193) || (b === 88 && c === 99)) {
      return false;
    }
    if (b === 175 && c === 48) {
      return false;
    }
  }
  if ((a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) {
    return false;
  }
  return true;
}

function isPublicIpv6(address: string): boolean {
  const bytes = parseIpv6(address);
  if (!bytes) {
    return false;
  }
  const ipv4Mapped = bytes.subarray(0, 10).every((byte) => byte === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff;
  if (ipv4Mapped) {
    return isPublicIpv4(Array.from(bytes.subarray(12)).join('.'));
  }
  if (bytes.subarray(0, 12).every((byte) => byte === 0)) {
    return false;
  }
  if (((bytes[0] ?? 0) & 0xe0) !== 0x20) {
    return false;
  }
  if (
    bytes[0] === 0x20 &&
    bytes[1] === 0x01 &&
    (((bytes[2] ?? 0) & 0xfe) === 0 ||
      (bytes[2] === 0x0d && bytes[3] === 0xb8))
  ) {
    return false;
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return false;
  }
  // IANA currently reserves 3f00::/8, including the returned 6bone
  // allocation 3ffe::/16 and the documentation prefix 3fff::/20.
  if (bytes[0] === 0x3f) {
    return false;
  }
  return true;
}

function parseIpv6(address: string): Buffer | null {
  if (address.includes('%')) {
    return null;
  }
  let value = address.toLowerCase();
  const lastColon = value.lastIndexOf(':');
  const tail = value.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!isPublicOrPrivateIpv4Syntax(tail)) {
      return null;
    }
    const parts = tail.split('.').map(Number);
    const high = ((parts[0] ?? 0) << 8) | (parts[1] ?? 0);
    const low = ((parts[2] ?? 0) << 8) | (parts[3] ?? 0);
    value = value.slice(0, lastColon + 1) + high.toString(16) + ':' + low.toString(16);
  }
  const halves = value.split('::');
  if (halves.length > 2) {
    return null;
  }
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) {
    return null;
  }
  const groups = halves.length === 2
    ? [...left, ...Array.from({ length: missing }, () => '0'), ...right]
    : left;
  if (
    groups.length !== 8 ||
    groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))
  ) {
    return null;
  }
  const result = Buffer.alloc(16);
  groups.forEach((group, index) => result.writeUInt16BE(Number.parseInt(group, 16), index * 2));
  return result;
}

function isPublicOrPrivateIpv4Syntax(address: string): boolean {
  const octets = address.split('.');
  return octets.length === 4 && octets.every((octet) => {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(octet)) {
      return false;
    }
    const number = Number(octet);
    return number >= 0 && number <= 255;
  });
}

function parseContentLength(
  value: string | string[] | undefined,
  field: string,
): number | undefined {
  const raw = singleHeaderOrThrow(value, field, 'download_failed');
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new ImageInputError(field + ' could not be downloaded', 'download_failed', 502);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw tooLargeError(field);
  }
  return parsed;
}

function parseContentType(
  value: string | string[] | undefined,
  field: string,
): string | undefined {
  const raw = singleHeaderOrThrow(value, field, 'download_failed');
  const normalized = raw?.split(';', 1)[0]?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  return normalized === 'image/jpg' ? 'image/jpeg' : normalized;
}

function singleHeaderOrThrow(
  value: string | string[] | undefined,
  field: string,
  code: 'download_failed' | 'redirect_failed',
): string | undefined {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return undefined;
    }
    if (value.length === 1) {
      return value[0];
    }
    const message = code === 'redirect_failed'
      ? field + ' returned an invalid image redirect'
      : field + ' could not be downloaded';
    throw new ImageInputError(message, code, 502);
  }
  return value;
}

function validateMaxBytes(maxBytes: number, field: string): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw inputError(field, 'has an invalid image byte limit', 'invalid_reference');
  }
}

function normalizeField(field: string): string {
  const normalized = typeof field === 'string' ? field.trim() : '';
  return /^[A-Za-z0-9_.\[\]-]{1,256}$/.test(normalized) ? normalized : 'image input';
}

function throwIfAborted(signal: AbortSignal | undefined, field: string): void {
  if (signal?.aborted) {
    throw abortedError(field);
  }
}

function inputError(
  field: string,
  message: string,
  code: 'invalid_reference' | 'unsupported_media_type',
): ImageInputError {
  return new ImageInputError(field + ' ' + message, code, 400);
}

function invalidImageError(field: string, statusCode: 400 | 502): ImageInputError {
  return new ImageInputError(field + ' does not contain a supported image', 'invalid_image', statusCode);
}

function animatedImageError(field: string, statusCode: 400 | 502): ImageInputError {
  return new ImageInputError(field + ' must contain a single-frame image', 'animated_image', statusCode);
}

function tooLargeError(field: string): ImageInputError {
  return new ImageInputError(field + ' exceeds the configured image byte limit', 'image_too_large', 413);
}

function unsafeAddressError(field: string): ImageInputError {
  return new ImageInputError(field + ' resolves to a blocked network address', 'unsafe_address', 400);
}

function timeoutError(field: string): ImageInputError {
  return new ImageInputError(field + ' image download timed out', 'timeout', 504);
}

function abortedError(field: string): ImageInputError {
  return new ImageInputError(field + ' image resolution was cancelled', 'aborted', 400);
}
