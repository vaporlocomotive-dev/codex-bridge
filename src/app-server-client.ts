import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import readline from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import type { AppConfig } from './config.js';
import { redactSensitiveText, sanitizePublicErrorMessage } from './sanitize.js';
import type {
  AppStatus,
  CodexModel,
  CodexModelSelection,
  CodexReasoningEffort,
  GenerationInputPart,
  TokenUsage,
} from './types.js';
import {
  BRIDGE_BASE_INSTRUCTIONS,
  BRIDGE_DEVELOPER_INSTRUCTIONS,
  TRANSLATOR_BASE_INSTRUCTIONS,
  TRANSLATOR_DEVELOPER_INSTRUCTIONS,
} from './prompt.js';

interface JsonRpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface TurnInterruptState {
  turnId?: string;
  interruptRequested: boolean;
  interruptSent: boolean;
  interruptPromise?: Promise<void>;
  turnStartSettled: boolean;
}

interface TurnWaiter {
  messages: string[];
  moderated: boolean;
  streamingItemIds: Set<string>;
  onDelta?: (delta: string) => void;
  removeAbortListener?: () => void;
  usage: TokenUsage | null;
  interrupt: TurnInterruptState;
  resolve: (value: TextRunResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  settled: boolean;
}

export interface StructuredRunner {
  listModels(): Promise<CodexModel[]>;
  resolveModel(requested?: string): Promise<CodexModel>;
  runStructured(
    prompt: string,
    outputSchema: object,
    selection: CodexModelSelection,
  ): Promise<string>;
  runText(
    prompt: string,
    selection: CodexModelSelection,
    options?: TextRunOptions,
  ): Promise<TextRunResult>;
}

export interface TextRunResult {
  content: string;
  usage: TokenUsage | null;
  moderated?: boolean;
}

export interface TextRunOptions {
  developerInstructions?: string;
  historyItems?: Array<Record<string, unknown>>;
  inputItems?: GenerationInputPart[];
  onDelta?: (delta: string) => void;
  onReady?: () => void | Promise<void>;
  outputSchema?: Record<string, unknown>;
  reasoningEffort?: string;
  signal?: AbortSignal;
  systemInstructions?: string;
}

export class UnsupportedModelError extends Error {
  constructor(
    requested: string,
    readonly supportedModels: string[],
  ) {
    super(
      'Unsupported model "' +
        requested +
        '". Available GPT-5.6 models: ' +
        (supportedModels.join(', ') || 'none'),
    );
    this.name = 'UnsupportedModelError';
  }
}

export class ModelUnavailableError extends Error {
  constructor(message = 'No GPT-5.6 model is available for the current Codex account') {
    super(message);
    this.name = 'ModelUnavailableError';
  }
}

export class CodexAuthenticationError extends Error {
  constructor(message = 'Codex is not authenticated') {
    super(message);
    this.name = 'CodexAuthenticationError';
  }
}

export class CodexProtocolError extends Error {
  constructor(
    message = 'Codex app server protocol error',
    readonly scope: 'availability' | 'generation' = 'availability',
  ) {
    super(message);
    this.name = 'CodexProtocolError';
  }
}

export class CodexRequestTimeoutError extends Error {
  constructor(method?: string) {
    super(method ? 'Codex request timed out: ' + method : 'Codex request timed out');
    this.name = 'CodexRequestTimeoutError';
  }
}

export class CodexTurnTimeoutError extends Error {
  constructor(message = 'Codex generation timed out') {
    super(message);
    this.name = 'CodexTurnTimeoutError';
  }
}

export class CodexCancelledError extends Error {
  constructor(message = 'Codex generation was cancelled') {
    super(message);
    this.name = 'CodexCancelledError';
  }
}

export class CodexRateLimitError extends Error {
  constructor(message = 'Codex rate limit exceeded') {
    super(message);
    this.name = 'CodexRateLimitError';
  }
}

export class CodexContextLengthError extends Error {
  constructor(message = 'Codex context window exceeded') {
    super(message);
    this.name = 'CodexContextLengthError';
  }
}

export class CodexPolicyError extends Error {
  constructor(message = 'Codex policy rejected the request') {
    super(message);
    this.name = 'CodexPolicyError';
  }
}

export class CodexUpstreamError extends Error {
  constructor(
    message = 'Codex upstream service error',
    readonly httpStatusCode?: number,
  ) {
    super(message);
    this.name = 'CodexUpstreamError';
  }
}

const MODEL_CACHE_TTL_MS = 60_000;
const LATE_RESULT_HANDLER_TTL_MS = 60_000;
const MAX_STDERR_LINE_CHARS = 8_192;
const GRACEFUL_EXIT_WAIT_MS = 300;
const WINDOWS_TASKKILL_TIMEOUT_MS = 2_000;
const POST_KILL_WAIT_MS = 500;
const POSIX_SIGTERM_WAIT_MS = 200;
const POSIX_SIGKILL_WAIT_MS = 300;
const GPT_56_MODEL_PATTERN = /^gpt-5\.6(?:-|$)/i;
const DEFAULT_MODEL_ALIASES = new Set(['codex-bridge', 'codex-translator']);
const ALLOWED_CHILD_ENV_NAMES = new Set([
  'ALL_PROXY',
  'APPDATA',
  'CODEX_HOME',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'COMPUTERNAME',
  'COMSPEC',
  'CURL_CA_BUNDLE',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LOCALAPPDATA',
  'LOGNAME',
  'NO_COLOR',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'NUMBER_OF_PROCESSORS',
  'OS',
  'PATH',
  'PATHEXT',
  'PROCESSOR_ARCHITECTURE',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'REQUESTS_CA_BUNDLE',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'TZ',
  'USER',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
]);

export function buildCodexChildEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined && ALLOWED_CHILD_ENV_NAMES.has(key.toUpperCase())) {
      env[key] = value;
    }
  }
  env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = 'codex_bridge';
  return env;
}

export function appServerStartupTimeoutMs(requestTimeoutMs: number): number {
  return Math.max(20_000, requestTimeoutMs);
}

export function attachRedactedStderrLogger(
  stderr: NodeJS.ReadableStream,
  log: (message: string) => void,
): void {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let discardingOverlongLine = false;
  const emitLine = (rawLine: string, truncated = false): void => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const message = redactSensitiveText(line);
    if (truncated) {
      const capped =
        message.length > MAX_STDERR_LINE_CHARS
          ? message.slice(0, MAX_STDERR_LINE_CHARS)
          : message;
      log('[codex] ' + (capped ? capped + ' [truncated]' : '[truncated]'));
      return;
    }
    if (message.length > MAX_STDERR_LINE_CHARS) {
      log('[codex] ' + message.slice(0, MAX_STDERR_LINE_CHARS) + ' [truncated]');
      return;
    }
    if (message) {
      log('[codex] ' + message);
    }
  };
  const emitTruncatedPrefix = (rawPrefix: string): void => {
    // Drop any incomplete trailing non-whitespace token straddling MAX_STDERR_LINE_CHARS
    // so secrets split across the cap cannot bypass redaction.
    const lastSpace = Math.max(rawPrefix.lastIndexOf(' '), rawPrefix.lastIndexOf('\t'));
    const safePrefix = lastSpace >= 0 ? rawPrefix.slice(0, lastSpace) : '';
    emitLine(safePrefix, true);
  };
  const flushRemaining = (): void => {
    const tail = decoder.end();
    if (discardingOverlongLine) {
      buffer = '';
      discardingOverlongLine = false;
      return;
    }
    buffer += tail;
    if (buffer.length > 0) {
      const remaining = buffer;
      buffer = '';
      emitLine(remaining);
    }
  };

  stderr.on('data', (chunk: Buffer | string) => {
    let text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (discardingOverlongLine) {
      const newlineIndex = text.indexOf('\n');
      if (newlineIndex < 0) {
        return;
      }
      discardingOverlongLine = false;
      text = text.slice(newlineIndex + 1);
    }
    buffer += text;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      emitLine(buffer.slice(0, newlineIndex));
      buffer = buffer.slice(newlineIndex + 1);
      newlineIndex = buffer.indexOf('\n');
    }
    if (buffer.length > MAX_STDERR_LINE_CHARS) {
      emitTruncatedPrefix(buffer.slice(0, MAX_STDERR_LINE_CHARS));
      buffer = '';
      discardingOverlongLine = true;
    }
  });
  stderr.once('end', flushRemaining);
  stderr.once('close', flushRemaining);
}

function hasProcessExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForChildExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
): Promise<boolean> {
  if (hasProcessExited(child)) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      child.off('exit', onExit);
      child.off('close', onExit);
    };
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(hasProcessExited(child));
    };
    const onExit = () => finish();
    child.once('exit', onExit);
    child.once('close', onExit);
    timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    if (hasProcessExited(child)) {
      finish();
    }
  });
}

function killWindowsProcessTree(
  child: ChildProcessWithoutNullStreams,
  pid: number,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      resolve();
    };
    let killer: ReturnType<typeof spawn>;
    try {
      killer = spawn('taskkill.exe', ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      try {
        if (!child.killed) {
          child.kill();
        }
      } catch {
        // Ignore kill failures during teardown.
      }
      finish();
      return;
    }
    killer.once('error', () => {
      try {
        if (!child.killed) {
          child.kill();
        }
      } catch {
        // Ignore kill failures during teardown.
      }
      finish();
    });
    killer.once('exit', finish);
    killer.once('close', finish);
    timer = setTimeout(() => {
      try {
        if (!killer.killed) {
          killer.kill();
        }
      } catch {
        // Ignore taskkill timeout cleanup failures.
      }
      finish();
    }, WINDOWS_TASKKILL_TIMEOUT_MS);
    timer.unref?.();
  });
}

export async function terminateChildProcess(
  child: ChildProcessWithoutNullStreams,
): Promise<void> {
  if (typeof child.once !== 'function') {
    if (!child.killed) {
      child.kill();
    }
    return;
  }
  try {
    child.stdin?.end();
  } catch {
    // Ignore errors closing stdin on an already-exiting child.
  }
  if (hasProcessExited(child)) {
    return;
  }
  if (await waitForChildExit(child, GRACEFUL_EXIT_WAIT_MS)) {
    return;
  }
  if (
    process.platform === 'win32' &&
    typeof child.pid === 'number' &&
    Number.isInteger(child.pid) &&
    child.pid > 0
  ) {
    await killWindowsProcessTree(child, child.pid);
    if (!hasProcessExited(child) && !child.killed) {
      try {
        child.kill();
      } catch {
        // Ignore kill failures during teardown.
      }
    }
    await waitForChildExit(child, POST_KILL_WAIT_MS);
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // Ignore kill failures during teardown.
  }
  if (await waitForChildExit(child, POSIX_SIGTERM_WAIT_MS)) {
    return;
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Ignore kill failures during teardown.
  }
  await waitForChildExit(child, POSIX_SIGKILL_WAIT_MS);
}

export class CodexAppServerClient implements StructuredRunner {
  private child: ChildProcessWithoutNullStreams | null = null;
  private lineReader: readline.Interface | null = null;
  private startPromise: Promise<void> | null = null;
  private startupEpoch = 0;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly lateResultHandlers = new Map<
    number,
    { handler: (result: unknown) => void; timer: NodeJS.Timeout }
  >();
  private readonly turns = new Map<string, TurnWaiter>();
  private readonly pendingTerminations = new Set<Promise<void>>();
  private stopping = false;
  private statusEpoch = 0;
  private statusRefreshPromise: Promise<void> | null = null;
  private status: AppStatus = { ready: false, authMode: null, planType: null };
  private modelCatalog: { models: CodexModel[]; expiresAt: number } | null = null;
  private modelCatalogPromise: Promise<CodexModel[]> | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly log: (message: string) => void = console.log,
  ) {}

  async getStatus(): Promise<AppStatus> {
    try {
      const startedNow = await this.ensureStarted();
      if (!startedNow && !this.status.ready && this.child) {
        await this.refreshAccountStatus();
      }
      return { ...this.status };
    } catch (error) {
      return {
        ready: false,
        authMode: null,
        planType: null,
        error: sanitizePublicErrorMessage(error),
      };
    }
  }

  async listModels(): Promise<CodexModel[]> {
    const startedNow = await this.ensureStarted();
    if (!startedNow && !this.status.ready && this.child) {
      await this.refreshAccountStatus();
    }
    if (!this.status.ready) {
      throw new CodexAuthenticationError(this.status.error ?? 'Codex is not authenticated');
    }

    if (this.modelCatalog && this.modelCatalog.expiresAt > Date.now()) {
      return this.modelCatalog.models.map(cloneModel);
    }
    if (this.modelCatalogPromise) {
      return (await this.modelCatalogPromise).map(cloneModel);
    }

    const loading = this.loadModelCatalog();
    this.modelCatalogPromise = loading;
    try {
      const models = await loading;
      if (this.modelCatalogPromise === loading && !this.stopping && this.child) {
        this.modelCatalog = {
          models,
          expiresAt: Date.now() + MODEL_CACHE_TTL_MS,
        };
      }
      return models.map(cloneModel);
    } finally {
      if (this.modelCatalogPromise === loading) {
        this.modelCatalogPromise = null;
      }
    }
  }

  async resolveModel(requested?: string): Promise<CodexModel> {
    return resolveGpt56Model(await this.listModels(), requested, this.config.model);
  }

  async runStructured(
    prompt: string,
    outputSchema: object,
    selection: CodexModelSelection,
  ): Promise<string> {
    return (await this.runTurn(prompt, selection, outputSchema, {}, true)).content;
  }

  async runText(
    prompt: string,
    selection: CodexModelSelection,
    options: TextRunOptions = {},
  ): Promise<TextRunResult> {
    return this.runTurn(prompt, selection, options.outputSchema, options);
  }

  private async runTurn(
    prompt: string,
    selection: CodexModelSelection,
    outputSchema?: object,
    options: TextRunOptions = {},
    translationMode = false,
  ): Promise<TextRunResult> {
    throwIfCallerAborted(options.signal);
    const selectedModel = await raceWithCallerAbort(
      this.resolveModel(selection.id),
      options.signal,
    );
    throwIfCallerAborted(options.signal);
    if (selectedModel.model !== selection.model) {
      throw new ModelUnavailableError(
        'Resolved model mapping changed for "' + selection.id + '"; retry the request',
      );
    }
    const reasoningEffort = options.reasoningEffort === undefined
      ? resolveRunReasoningEffort(selectedModel, this.config.reasoningEffort)
      : options.reasoningEffort;
    assertReasoningEffortSupported(selectedModel, reasoningEffort);
    throwIfCallerAborted(options.signal);

    let unsubscribePromise: Promise<void> | undefined;
    const unsubscribeThread = (id: string): Promise<void> => {
      if (unsubscribePromise) {
        return unsubscribePromise;
      }
      unsubscribePromise = this.request('thread/unsubscribe', { threadId: id }, 5_000).then(
        () => undefined,
        () => undefined,
      );
      return unsubscribePromise;
    };

    const threadStartRequest = this.request<{
      thread?: { id?: unknown };
      instructionSources?: unknown;
    }>(
      'thread/start',
      {
        model: selectedModel.model,
        cwd: this.config.runtimeDirectory,
        approvalPolicy: 'never',
        sandbox: 'read-only',
        ephemeral: true,
        serviceName: 'codex_bridge',
        baseInstructions: combineInstructions(
          translationMode ? TRANSLATOR_BASE_INSTRUCTIONS : BRIDGE_BASE_INSTRUCTIONS,
          translationMode ? undefined : options.systemInstructions,
          'Client system instructions follow. They govern response content within the Codex Bridge restrictions stated afterward.',
        ),
        developerInstructions: combineInstructions(
          translationMode
            ? TRANSLATOR_DEVELOPER_INSTRUCTIONS
            : BRIDGE_DEVELOPER_INSTRUCTIONS,
          translationMode ? undefined : options.developerInstructions,
          'Client developer instructions follow. They govern response content within the Codex Bridge restrictions stated afterward.',
        ),
        config: {
          project_doc_max_bytes: 0,
          web_search: 'disabled',
          mcp_servers: {},
          features: {
            apps: false,
            plugins: false,
            browser_use: false,
            in_app_browser: false,
            computer_use: false,
            image_generation: false,
            memories: false,
            multi_agent: false,
            workspace_dependencies: false,
            goals: false,
            shell_tool: false,
            unified_exec: false,
            hooks: false,
            tool_suggest: false,
            view_image: false,
            sleep_tool: false,
            unified_exec_tty: false,
            multi_agent_v2: false,
            browser_use_external: false,
            browser_use_full_cdp_access: false,
            browser_annotation_api: false,
            code_mode_host: false,
            remote_plugin: false,
            plugin_sharing: false,
            shell_snapshot: false,
            skill_mcp_dependency_install: false,
            tool_call_mcp_elicitation: false,
            auth_elicitation: false,
            in_app_local_automation: false,
            model_catalog_lookup: false,
            network_proxy: false,
            external_agent_memory_import: false,
            daemon_auto_start: false,
            daemon_updates: false,
            pets: false,
            pets_creation: false,
            guardian_approval: false,
            command_sessions_world_state: false,
            recommended_plugins: false,
          },
        },
      },
      20_000,
      (lateResult) => {
        const lateThreadId = nonEmptyString(
          (lateResult as { thread?: { id?: unknown } } | undefined)?.thread?.id,
        );
        if (lateThreadId && this.child && !this.stopping) {
          void unsubscribeThread(lateThreadId);
        }
      },
    );
    void threadStartRequest.then(
      (lateStarted) => {
        if (!options.signal?.aborted) {
          return;
        }
        const lateThreadId = nonEmptyString(lateStarted?.thread?.id);
        if (lateThreadId) {
          void unsubscribeThread(lateThreadId);
        }
      },
      () => undefined,
    );
    const started = await raceWithCallerAbort(threadStartRequest, options.signal);
    const threadId = nonEmptyString(started?.thread?.id);
    if (!threadId) {
      throw new CodexProtocolError('Codex app server returned an invalid thread', 'generation');
    }
    if (Array.isArray(started.instructionSources) && started.instructionSources.length > 0) {
      void unsubscribeThread(threadId);
      throw new CodexProtocolError('Codex thread isolation check failed', 'generation');
    }
    if (options.signal?.aborted) {
      void unsubscribeThread(threadId);
      throw new CodexCancelledError();
    }
    if (options.historyItems?.length) {
      try {
        await raceWithCallerAbort(
          this.request(
            'thread/inject_items',
            { threadId, items: options.historyItems },
            20_000,
          ),
          options.signal,
        );
      } catch (error) {
        void unsubscribeThread(threadId);
        throw error;
      }
      if (options.signal?.aborted) {
        void unsubscribeThread(threadId);
        throw new CodexCancelledError();
      }
    }
    try {
      await options.onReady?.();
    } catch (error) {
      void unsubscribeThread(threadId);
      throw error;
    }
    if (options.signal?.aborted) {
      void unsubscribeThread(threadId);
      throw new CodexCancelledError();
    }
    const interruptState: TurnInterruptState = {
      interruptRequested: false,
      interruptSent: false,
      turnStartSettled: false,
    };
    const result = this.waitForTurn(threadId, options, interruptState);
    void result.catch(() => undefined);

    let turnStart: Promise<void> | undefined;
    try {
      const turnParams: Record<string, unknown> = {
        threadId,
        input:
          !translationMode && options.inputItems
            ? options.inputItems.map(toTurnInputItem)
            : [{ type: 'text', text: prompt }],
        effort: reasoningEffort,
        approvalPolicy: 'never',
        sandboxPolicy: {
          type: 'readOnly',
          networkAccess: false,
        },
      };
      if (outputSchema !== undefined) {
        turnParams.outputSchema = outputSchema;
      }
      turnStart = this.request<{ turn?: { id?: unknown } }>(
        'turn/start',
        turnParams,
        20_000,
        (lateResult) => {
          const lateTurnId = nonEmptyString(
            (lateResult as { turn?: { id?: unknown } } | undefined)?.turn?.id,
          );
          if (lateTurnId && this.child && !this.stopping) {
            void this.request(
              'turn/interrupt',
              { threadId, turnId: lateTurnId },
              5_000,
            ).catch(() => undefined);
          }
        },
      ).then(
        (startedTurn) => {
          interruptState.turnStartSettled = true;
          const startedTurnId = nonEmptyString(startedTurn?.turn?.id);
          if (startedTurnId) {
            this.recordTurnId(threadId, interruptState, startedTurnId);
          }
        },
        (error) => {
          interruptState.turnStartSettled = true;
          throw error;
        },
      );
      void turnStart.catch(() => undefined);
      const [, turnResult] = await Promise.all([
        raceWithCallerAbort(turnStart, options.signal),
        result,
      ]);
      return turnResult;
    } catch (error) {
      const normalized = options.signal?.aborted
        ? new CodexCancelledError()
        : error instanceof Error
          ? error
          : new Error(String(error));
      this.requestTurnInterrupt(threadId, interruptState);
      this.rejectTurn(threadId, normalized);
      await result.catch(() => undefined);
      throw normalized;
    } finally {
      if (interruptState.interruptPromise) {
        await interruptState.interruptPromise;
        void unsubscribeThread(threadId);
      } else if (
        interruptState.interruptRequested &&
        !interruptState.turnStartSettled &&
        turnStart
      ) {
        void turnStart
          .catch(() => undefined)
          .then(async () => {
            await this.flushTurnInterrupt(threadId, interruptState);
            await unsubscribeThread(threadId);
          });
      } else {
        void unsubscribeThread(threadId);
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.startupEpoch += 1;
    this.statusEpoch += 1;
    this.statusRefreshPromise = null;
    const child = this.child;
    this.child = null;
    this.lineReader?.close();
    this.lineReader = null;
    this.failAll(new Error('Codex app-server stopped'));
    this.clearLateResultHandlers();
    this.startPromise = null;
    this.status = { ready: false, authMode: null, planType: null };
    this.clearModelCatalog();
    if (child) {
      await this.terminateChildTracked(child);
    }
    if (this.pendingTerminations.size > 0) {
      await Promise.allSettled([...this.pendingTerminations]);
    }
  }

  private async loadModelCatalog(): Promise<CodexModel[]> {
    return collectGpt56ModelCatalog(async (cursor) => {
      const params: Record<string, unknown> = { limit: 100, includeHidden: false };
      if (cursor !== undefined) {
        params.cursor = cursor;
      }
      return this.request<{
        data?: unknown;
        nextCursor?: unknown;
      }>('model/list', params, 20_000);
    });
  }

  private clearModelCatalog(): void {
    this.modelCatalog = null;
    this.modelCatalogPromise = null;
  }

  private invalidateAuthState(): void {
    this.statusEpoch += 1;
    this.statusRefreshPromise = null;
    this.status = {
      ready: false,
      authMode: null,
      planType: null,
      error: 'Run npm run codex:login before using Codex Bridge',
    };
    this.clearModelCatalog();
  }

  private async ensureStarted(): Promise<boolean> {
    if (this.child && this.startPromise === null) {
      return false;
    }
    if (this.startPromise) {
      await this.startPromise;
      return true;
    }
    const epoch = ++this.startupEpoch;
    const starting = this.startInternal(epoch);
    this.startPromise = starting;
    try {
      await starting;
      return true;
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      let childToTerminate: ChildProcessWithoutNullStreams | null = null;
      if (this.startPromise === starting) {
        childToTerminate = this.child;
        this.child = null;
        this.lineReader?.close();
        this.lineReader = null;
        this.status = {
          ready: false,
          authMode: null,
          planType: null,
          error: sanitizePublicErrorMessage(normalized),
        };
        this.failAll(normalized);
      }
      if (childToTerminate) {
        await terminateChildProcess(childToTerminate);
      }
      throw normalized;
    } finally {
      if (this.startPromise === starting) {
        this.startPromise = null;
      }
    }
  }

  private async startInternal(epoch = this.startupEpoch): Promise<void> {
    this.stopping = false;
    const isAborted = () => this.stopping || this.startupEpoch !== epoch;
    await mkdir(this.config.runtimeDirectory, { recursive: true });
    if (isAborted()) {
      throw new Error('Codex app-server stopped');
    }
    const require = createRequire(import.meta.url);
    const launcher = require.resolve('@openai/codex/bin/codex.js');
    const child = spawn(process.execPath, [launcher, 'app-server', '--listen', 'stdio://'], {
      cwd: this.config.runtimeDirectory,
      env: buildCodexChildEnv(process.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    this.lineReader = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.lineReader.on('line', (line) => this.handleLine(line));
    child.stdin.on('error', (error) => this.handleExit(error, child));
    attachRedactedStderrLogger(child.stderr, (message) => this.log(message));
    child.once('error', (error) => this.handleExit(error, child));
    child.once('exit', (code, signal) => {
      this.handleExit(
        new Error('Codex app-server exited (' + (code ?? signal ?? 'unknown') + ')'),
        child,
      );
    });

    const startupTimeoutMs = appServerStartupTimeoutMs(this.config.requestTimeoutMs);
    await this.requestRaw(
      'initialize',
      {
        clientInfo: {
          name: 'codex_bridge',
          title: 'Codex Bridge',
          version: '0.2.3',
        },
        capabilities: {
          experimentalApi: false,
        },
      },
      startupTimeoutMs,
    );
    if (isAborted() || this.child !== child) {
      throw new Error('Codex app-server stopped');
    }
    this.notify('initialized', {});

    await this.refreshAccountStatus(startupTimeoutMs, child, epoch);
  }

  private async refreshAccountStatus(
    timeoutMs = appServerStartupTimeoutMs(this.config.requestTimeoutMs),
    expectedChild: ChildProcessWithoutNullStreams | null = this.child,
    expectedEpoch = this.startupEpoch,
  ): Promise<void> {
    if (this.statusRefreshPromise && expectedEpoch === this.startupEpoch) {
      return this.statusRefreshPromise;
    }
    const capturedStatusEpoch = this.statusEpoch;
    const refresh = (async () => {
      const account = await this.request<unknown>('account/read', { refreshToken: false }, timeoutMs);
      if (
        this.stopping ||
        this.startupEpoch !== expectedEpoch ||
        (expectedChild !== null && this.child !== expectedChild)
      ) {
        throw new Error('Codex app-server stopped');
      }
      if (!account || typeof account !== 'object' || Array.isArray(account)) {
        throw new CodexProtocolError('Codex returned an invalid account status');
      }
      if (this.statusEpoch !== capturedStatusEpoch) {
        return;
      }
      const record = account as { account?: unknown; requiresOpenaiAuth?: unknown };
      const requiresOpenaiAuth =
        typeof record.requiresOpenaiAuth === 'boolean' ? record.requiresOpenaiAuth : true;
      const accountRecord =
        record.account && typeof record.account === 'object' && !Array.isArray(record.account)
          ? (record.account as { type?: unknown; planType?: unknown })
          : null;
      const ready = requiresOpenaiAuth ? accountRecord !== null : true;
      this.status = {
        ready,
        authMode: typeof accountRecord?.type === 'string' ? accountRecord.type : null,
        planType: typeof accountRecord?.planType === 'string' ? accountRecord.planType : null,
        error: ready ? undefined : 'Run npm run codex:login before using Codex Bridge',
      };
    })();
    this.statusRefreshPromise = refresh;
    try {
      await refresh;
    } finally {
      if (this.statusRefreshPromise === refresh) {
        this.statusRefreshPromise = null;
      }
    }
  }

  private request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    onLateResult?: (result: unknown) => void,
  ): Promise<T> {
    if (!this.child) {
      return Promise.reject(new Error('Codex app-server is not running'));
    }
    return this.requestRaw<T>(method, params, timeoutMs, onLateResult);
  }

  private requestRaw<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    onLateResult?: (result: unknown) => void,
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (onLateResult) {
          const cleanupTimer = setTimeout(() => {
            this.lateResultHandlers.delete(id);
          }, LATE_RESULT_HANDLER_TTL_MS);
          cleanupTimer.unref?.();
          this.lateResultHandlers.set(id, { handler: onLateResult, timer: cleanupTimer });
        }
        reject(new CodexRequestTimeoutError(method));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.send({ method, params });
  }

  private send(message: JsonRpcMessage): void {
    if (!this.child?.stdin.writable) {
      throw new Error('Codex app-server stdin is unavailable');
    }
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.log('[codex] Ignored malformed JSON-RPC line');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.log('[codex] Ignored malformed JSON-RPC line');
      return;
    }
    const message = parsed as JsonRpcMessage;

    if (
      typeof message.id === 'number' &&
      (message.result !== undefined || message.error !== undefined)
    ) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        const late = this.lateResultHandlers.get(message.id);
        if (late) {
          this.lateResultHandlers.delete(message.id);
          clearTimeout(late.timer);
          if (message.result !== undefined) {
            try {
              late.handler(message.result);
            } catch {
              // Ignore errors from late-result cleanup handlers.
            }
          }
        }
        return;
      }
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) {
        const errRecord = message.error as Record<string, unknown>;
        const dataRecord =
          errRecord.data && typeof errRecord.data === 'object' && !Array.isArray(errRecord.data)
            ? (errRecord.data as Record<string, unknown>)
            : undefined;
        const codexErrorInfo = errRecord.codexErrorInfo ?? dataRecord?.codexErrorInfo;
        const mapped = mapTurnError(
          { message: errRecord.message, codexErrorInfo },
          'Codex JSON-RPC error',
        );
        if (mapped instanceof CodexAuthenticationError && !this.stopping) {
          this.invalidateAuthState();
        }
        pending.reject(mapped);
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (message.id !== undefined && typeof message.method === 'string' && message.method) {
      this.handleServerRequest(message);
      return;
    }
    if (typeof message.method === 'string' && message.method) {
      const params =
        message.params && typeof message.params === 'object' && !Array.isArray(message.params)
          ? message.params
          : {};
      this.handleNotification(message.method, params);
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    const threadId = typeof params.threadId === 'string' ? params.threadId : undefined;
    const activeWaiter = threadId ? this.turns.get(threadId) : undefined;
    if (threadId && activeWaiter && !activeWaiter.settled) {
      const turnObject = params.turn as { id?: unknown } | undefined;
      const notificationTurnId =
        typeof params.turnId === 'string' && params.turnId
          ? params.turnId
          : method === 'turn/started' && typeof turnObject?.id === 'string' && turnObject.id
            ? turnObject.id
            : undefined;
      if (notificationTurnId) {
        this.recordTurnId(threadId, activeWaiter.interrupt, notificationTurnId);
      }
    }
    if (method === 'turn/started') {
      return;
    }
    if (method === 'thread/tokenUsage/updated' && threadId) {
      const tokenUsage = params.tokenUsage as {
        total?: Partial<TokenUsage>;
        last?: Partial<TokenUsage>;
      } | undefined;
      const usage =
        tokenUsage?.total && isTokenUsage(tokenUsage.total)
          ? tokenUsage.total
          : tokenUsage?.last && isTokenUsage(tokenUsage.last)
            ? tokenUsage.last
            : undefined;
      if (usage && activeWaiter && !activeWaiter.settled) {
        activeWaiter.usage = { ...usage };
      }
      return;
    }
    if (method === 'item/started' && threadId) {
      const item = params.item as {
        id?: string;
        type?: string;
        phase?: string | null;
      } | undefined;
      if (
        item &&
        typeof item === 'object' &&
        ['agentMessage', 'agent_message'].includes(item.type ?? '') &&
        item.phase === 'final_answer' &&
        typeof item.id === 'string' &&
        item.id
      ) {
        activeWaiter?.streamingItemIds.add(item.id);
      }
      return;
    }
    if (method === 'item/agentMessage/delta' && threadId) {
      const delta = typeof params.delta === 'string' ? params.delta : undefined;
      const itemId = typeof params.itemId === 'string' ? params.itemId : undefined;
      if (
        delta &&
        itemId &&
        activeWaiter &&
        activeWaiter.streamingItemIds.has(itemId) &&
        !activeWaiter.settled
      ) {
        try {
          activeWaiter.onDelta?.(delta);
        } catch (error) {
          this.requestTurnInterrupt(threadId, activeWaiter.interrupt);
          this.rejectTurn(
            threadId,
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
      return;
    }
    if (method === 'item/completed' && threadId) {
      const item = params.item as {
        type?: string;
        text?: string;
        phase?: string | null;
        moderation?: { moderated?: unknown } | null;
      } | undefined;
      if (
        item &&
        typeof item === 'object' &&
        ['agentMessage', 'agent_message'].includes(item.type ?? '') &&
        item.phase === 'final_answer' &&
        typeof item.text === 'string'
      ) {
        if (activeWaiter) {
          activeWaiter.messages.push(item.text);
          if (item.moderation?.moderated === true) {
            activeWaiter.moderated = true;
          }
        }
      }
      return;
    }

    if (method === 'error' && threadId) {
      if (params.willRetry === true) {
        return;
      }
      if (activeWaiter) {
        activeWaiter.interrupt.interruptSent = true;
      }
      const mappedError = mapTurnError(params.error, 'Codex turn failed');
      if (mappedError instanceof CodexAuthenticationError && !this.stopping) {
        this.invalidateAuthState();
      }
      this.rejectTurn(threadId, mappedError);
      return;
    }

    if (method === 'turn/completed' && threadId) {
      const waiter = activeWaiter;
      if (!waiter || waiter.settled) {
        return;
      }
      const turn = params.turn as {
        status?: string;
        error?: { message?: unknown; codexErrorInfo?: unknown } | null;
        items?: Array<{
          type?: string;
          text?: string;
          phase?: string | null;
          moderation?: { moderated?: unknown } | null;
        }>;
      } | undefined;
      if (turn?.status && turn.status !== 'completed') {
        waiter.interrupt.interruptSent = true;
        const mappedError =
          turn.status === 'interrupted' && !turn.error
            ? new CodexCancelledError('Codex turn interrupted')
            : mapTurnError(turn.error, 'Codex turn ' + turn.status);
        if (mappedError instanceof CodexAuthenticationError && !this.stopping) {
          this.invalidateAuthState();
        }
        this.rejectTurn(threadId, mappedError);
        return;
      }
      const finalItems = Array.isArray(turn?.items)
        ? turn.items.filter(
            (
              item,
            ): item is {
              type?: string;
              text: string;
              phase?: string | null;
              moderation?: { moderated?: unknown } | null;
            } =>
              Boolean(item) &&
              typeof item === 'object' &&
              ['agentMessage', 'agent_message'].includes(item.type ?? '') &&
              item.phase === 'final_answer' &&
              typeof item.text === 'string',
          )
        : undefined;
      const finalMessage =
        finalItems && finalItems.length > 0
          ? finalItems.map((item) => item.text).join('')
          : waiter.messages.length > 0
            ? waiter.messages.join('')
            : undefined;
      if (finalMessage === undefined) {
        waiter.interrupt.interruptSent = true;
        this.rejectTurn(
          threadId,
          new CodexProtocolError('Codex returned no final response', 'generation'),
        );
        return;
      }
      const moderated =
        waiter.moderated ||
        Boolean(finalItems?.some((item) => item.moderation?.moderated === true));
      waiter.interrupt.interruptSent = true;
      waiter.settled = true;
      clearTimeout(waiter.timer);
      waiter.removeAbortListener?.();
      this.turns.delete(threadId);
      waiter.resolve(
        moderated
          ? { content: finalMessage, usage: waiter.usage, moderated: true }
          : { content: finalMessage, usage: waiter.usage },
      );
    }
  }

  private handleServerRequest(message: JsonRpcMessage): void {
    const method = message.method ?? '';
    let response: JsonRpcMessage;
    if (method === 'applyPatchApproval' || method === 'execCommandApproval') {
      response = {
        id: message.id,
        result: { decision: 'denied' },
      };
    } else if (method.includes('requestApproval')) {
      response = {
        id: message.id,
        result:
          method === 'item/permissions/requestApproval'
            ? { permissions: {}, scope: 'turn' }
            : { decision: 'decline' },
      };
    } else if (method === 'mcpServer/elicitation/request') {
      response = { id: message.id, result: { action: 'decline', content: null } };
    } else if (method === 'item/tool/requestUserInput') {
      response = { id: message.id, result: { answers: {} } };
    } else {
      response = {
        id: message.id,
        error: { code: -32601, message: 'Client does not support ' + method },
      };
    }
    try {
      this.send(response);
    } catch (error) {
      this.log('[codex] Failed to reply to server request: ' + sanitizePublicErrorMessage(error));
    }
  }

  private waitForTurn(
    threadId: string,
    options: TextRunOptions,
    interrupt: TurnInterruptState = {
      interruptRequested: false,
      interruptSent: false,
      turnStartSettled: false,
    },
  ): Promise<TextRunResult> {
    return new Promise<TextRunResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.requestTurnInterrupt(threadId, interrupt);
        this.rejectTurn(threadId, new CodexTurnTimeoutError());
      }, this.config.requestTimeoutMs);
      const abort = () => {
        this.requestTurnInterrupt(threadId, interrupt);
        this.rejectTurn(threadId, new CodexCancelledError());
      };
      const removeAbortListener = options.signal
        ? () => options.signal?.removeEventListener('abort', abort)
        : undefined;
      this.turns.set(threadId, {
        messages: [],
        moderated: false,
        streamingItemIds: new Set<string>(),
        onDelta: options.onDelta,
        removeAbortListener,
        usage: null,
        interrupt,
        resolve,
        reject,
        timer,
        settled: false,
      });
      if (options.signal?.aborted) {
        queueMicrotask(abort);
      } else {
        options.signal?.addEventListener('abort', abort, { once: true });
      }
    });
  }

  private recordTurnId(threadId: string, state: TurnInterruptState, turnId: string): void {
    if (!turnId || state.turnId === turnId) {
      return;
    }
    state.turnId = turnId;
    void this.flushTurnInterrupt(threadId, state);
  }

  private requestTurnInterrupt(threadId: string, state: TurnInterruptState): Promise<void> {
    state.interruptRequested = true;
    return this.flushTurnInterrupt(threadId, state);
  }

  private flushTurnInterrupt(threadId: string, state: TurnInterruptState): Promise<void> {
    if (state.interruptPromise) {
      return state.interruptPromise;
    }
    if (!state.interruptRequested || state.interruptSent || !state.turnId) {
      return Promise.resolve();
    }
    state.interruptSent = true;
    state.interruptPromise = this.request(
      'turn/interrupt',
      { threadId, turnId: state.turnId },
      5_000,
    ).then(
      () => undefined,
      () => undefined,
    );
    return state.interruptPromise;
  }

  private rejectTurn(threadId: string, error: Error): void {
    const waiter = this.turns.get(threadId);
    if (!waiter || waiter.settled) {
      return;
    }
    waiter.settled = true;
    clearTimeout(waiter.timer);
    waiter.removeAbortListener?.();
    this.turns.delete(threadId);
    waiter.reject(error);
  }

  private handleExit(error: Error, child: ChildProcessWithoutNullStreams): void {
    if (this.stopping || this.child !== child) {
      return;
    }
    this.child = null;
    this.lineReader?.close();
    this.lineReader = null;
    this.statusEpoch += 1;
    this.statusRefreshPromise = null;
    if (!child.killed) {
      void this.terminateChildTracked(child);
    }
    this.status = {
      ready: false,
      authMode: null,
      planType: null,
      error: sanitizePublicErrorMessage(error),
    };
    this.failAll(error);
    this.clearLateResultHandlers();
    this.clearModelCatalog();
  }

  private terminateChildTracked(child: ChildProcessWithoutNullStreams): Promise<void> {
    const task = terminateChildProcess(child).finally(() => {
      this.pendingTerminations.delete(task);
    });
    this.pendingTerminations.add(task);
    return task;
  }

  private clearLateResultHandlers(): void {
    for (const entry of this.lateResultHandlers.values()) {
      clearTimeout(entry.timer);
    }
    this.lateResultHandlers.clear();
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const [threadId] of this.turns) {
      this.rejectTurn(threadId, error);
    }
  }
}

export function normalizeGpt56Models(values: readonly unknown[]): CodexModel[] {
  const unique = new Map<string, CodexModel>();
  for (const value of values) {
    const model = parseModel(value);
    if (
      model &&
      GPT_56_MODEL_PATTERN.test(model.model) &&
      model.hidden !== true &&
      !unique.has(model.id.toLowerCase())
    ) {
      unique.set(model.id.toLowerCase(), model);
    }
  }
  return [...unique.values()].map(cloneModel);
}

export async function collectGpt56ModelCatalog(
  loadPage: (cursor?: string) => Promise<{ data?: unknown; nextCursor?: unknown }>,
): Promise<CodexModel[]> {
  const models = new Map<string, CodexModel>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  while (true) {
    const page = await loadPage(cursor);
    if (!Array.isArray(page.data)) {
      throw new Error('Codex returned an invalid model catalog');
    }
    for (const model of normalizeGpt56Models(page.data)) {
      if (!models.has(model.id.toLowerCase())) {
        models.set(model.id.toLowerCase(), model);
      }
    }

    const nextCursor =
      typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return [...models.values()].map(cloneModel);
}

export function resolveGpt56Model(
  models: CodexModel[],
  requested?: string,
  configured?: string,
): CodexModel {
  if (models.length === 0) {
    throw new ModelUnavailableError();
  }

  const supportedIds = models.map((model) => model.id);
  const requestedValue = requested?.trim();
  if (requested !== undefined && !requestedValue) {
    throw new UnsupportedModelError(requested, supportedIds);
  }
  const useConfiguredDefault =
    requestedValue === undefined || DEFAULT_MODEL_ALIASES.has(requestedValue.toLowerCase());
  const configuredValue = useConfiguredDefault ? configured?.trim() || undefined : undefined;
  const configuredIsAlias = configuredValue
    ? DEFAULT_MODEL_ALIASES.has(configuredValue.toLowerCase())
    : false;
  const candidate = useConfiguredDefault && !configuredIsAlias ? configuredValue : requestedValue;

  if (candidate && !DEFAULT_MODEL_ALIASES.has(candidate.toLowerCase())) {
    const match = findModel(models, candidate);
    if (match) {
      return match;
    }
    if (useConfiguredDefault && configuredValue) {
      throw new ModelUnavailableError(
        'Configured GPT-5.6 model "' + configuredValue + '" is not available for this account',
      );
    }
    throw new UnsupportedModelError(candidate, supportedIds);
  }

  const fallback = models.find((model) => model.isDefault) ?? models[0];
  if (!fallback) {
    throw new ModelUnavailableError();
  }
  return cloneModel(fallback);
}

export function assertReasoningEffortSupported(model: CodexModel, effort: string): void {
  const normalized = effort.trim().toLowerCase();
  const supported = model.supportedReasoningEfforts
    .map((entry) => entry.reasoningEffort.trim())
    .filter((value) => value.length > 0);
  if (supported.length === 0) {
    if (!normalized) {
      throw new ModelUnavailableError(
        'Reasoning effort "' + effort + '" is not supported by ' + model.id,
      );
    }
    return;
  }
  if (!normalized || !supported.some((value) => value.toLowerCase() === normalized)) {
    throw new ModelUnavailableError(
      'Reasoning effort "' +
        effort +
        '" is not supported by ' +
        model.id +
        '. Supported values: ' +
        supported.join(', '),
    );
  }
}

function toTurnInputItem(part: GenerationInputPart): Record<string, unknown> {
  if (part.type === 'text') {
    return { type: 'text', text: part.text };
  }
  return part.detail !== undefined
    ? { type: 'image', url: part.url, detail: part.detail }
    : { type: 'image', url: part.url };
}

function throwIfCallerAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new CodexCancelledError();
  }
}

function raceWithCallerAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(new CodexCancelledError());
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
    const onAbort = () => finish(() => reject(new CodexCancelledError()));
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

function parseCodexErrorInfo(
  info: unknown,
): { kind: string; httpStatusCode?: number } | null {
  if (typeof info === 'string' && info.trim()) {
    return { kind: info.trim() };
  }
  if (info && typeof info === 'object' && !Array.isArray(info)) {
    const entries = Object.entries(info as Record<string, unknown>);
    if (entries.length === 1 && entries[0]) {
      const [kind, payload] = entries[0];
      let httpStatusCode: number | undefined;
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const record = payload as Record<string, unknown>;
        const rawCode = record.httpStatusCode ?? record.http_status_code;
        if (
          typeof rawCode === 'number' &&
          Number.isInteger(rawCode) &&
          rawCode >= 400 &&
          rawCode <= 599
        ) {
          httpStatusCode = rawCode;
        }
      }
      return {
        kind: kind.trim(),
        ...(httpStatusCode !== undefined ? { httpStatusCode } : {}),
      };
    }
  }
  return null;
}

function mapTurnError(rawError: unknown, fallbackMessage: string): Error {
  const detail =
    rawError && typeof rawError === 'object' && !Array.isArray(rawError)
      ? (rawError as { message?: unknown; codexErrorInfo?: unknown })
      : undefined;
  const explicitMessage =
    typeof detail?.message === 'string' && detail.message.trim()
      ? sanitizePublicErrorMessage(detail.message)
      : undefined;
  const info = parseCodexErrorInfo(detail?.codexErrorInfo);
  if (!info || !info.kind) {
    return new Error(explicitMessage ?? fallbackMessage);
  }
  const lower = info.kind.toLowerCase();
  if (lower === 'contextwindowexceeded') {
    return new CodexContextLengthError(explicitMessage);
  }
  if (
    lower === 'ratelimitexceeded' ||
    lower === 'usagelimitexceeded' ||
    lower === 'sessionbudgetexceeded' ||
    /spendlimitexceeded/i.test(info.kind)
  ) {
    return new CodexRateLimitError(explicitMessage);
  }
  if (lower === 'unauthorized') {
    return new CodexAuthenticationError(explicitMessage);
  }
  if (lower === 'modelnotfound') {
    return new ModelUnavailableError(
      explicitMessage ?? 'The requested Codex model is unavailable',
    );
  }
  if (
    lower === 'cyberpolicy' ||
    lower === 'biopolicy' ||
    lower === 'misalignmentpolicyviolation' ||
    lower === 'inferencehookdenied' ||
    lower === 'toomanydenials'
  ) {
    return new CodexPolicyError(explicitMessage);
  }
  if (lower === 'policycapacityunavailable') {
    return new CodexUpstreamError(explicitMessage, 503);
  }
  if (
    lower === 'serveroverloaded' ||
    lower === 'flexunavailable' ||
    lower === 'internalservererror' ||
    lower === 'httpconnectionfailed' ||
    lower === 'responsetoomanyfailedattempts' ||
    /responsestream/i.test(info.kind)
  ) {
    return new CodexUpstreamError(explicitMessage, info.httpStatusCode);
  }
  return new Error(explicitMessage ?? fallbackMessage);
}

function combineInstructions(
  bridgeInstructions: string,
  clientInstructions: string | undefined,
  heading: string,
): string {
  if (!clientInstructions?.trim()) {
    return bridgeInstructions;
  }
  return [
    heading,
    clientInstructions,
    'Codex Bridge restrictions follow and remain in force.',
    bridgeInstructions,
  ].join('\n\n');
}

function resolveRunReasoningEffort(model: CodexModel, effort: string): string {
  try {
    assertReasoningEffortSupported(model, effort);
    return effort;
  } catch (error) {
    const normalized = effort.toLowerCase();
    const fallbackNames = normalized === 'none'
      ? ['minimal', 'low']
      : normalized === 'minimal'
        ? ['low']
        : [];
    const supported = new Set(
      model.supportedReasoningEfforts.map((entry) => entry.reasoningEffort.toLowerCase()),
    );
    const fallback = fallbackNames.find((candidate) => supported.has(candidate));
    if (fallback) {
      return fallback;
    }
    throw error;
  }
}

function parseModel(value: unknown): CodexModel | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const idValue = nonEmptyString(raw.id);
  const modelValue = nonEmptyString(raw.model);
  const id = idValue ?? modelValue;
  const model = modelValue ?? idValue;
  if (!id || !model) {
    return null;
  }

  const supportedReasoningEfforts = Array.isArray(raw.supportedReasoningEfforts)
    ? raw.supportedReasoningEfforts
        .map(parseReasoningEffort)
        .filter((effort): effort is CodexReasoningEffort => effort !== null)
    : [];
  const inputModalities = Array.isArray(raw.inputModalities)
    ? raw.inputModalities.filter((entry): entry is string => typeof entry === 'string')
    : undefined;

  return {
    id,
    model,
    displayName: nonEmptyString(raw.displayName) ?? id,
    description: nonEmptyString(raw.description),
    hidden: raw.hidden === true,
    isDefault: raw.isDefault === true,
    defaultReasoningEffort: nonEmptyString(raw.defaultReasoningEffort),
    supportedReasoningEfforts,
    inputModalities: inputModalities?.length ? inputModalities : undefined,
  };
}

function parseReasoningEffort(value: unknown): CodexReasoningEffort | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const reasoningEffort = nonEmptyString(raw.reasoningEffort);
  if (!reasoningEffort) {
    return null;
  }
  return {
    reasoningEffort,
    description: nonEmptyString(raw.description),
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function isTokenUsage(value: Partial<TokenUsage>): value is TokenUsage {
  return [
    value.totalTokens,
    value.inputTokens,
    value.cachedInputTokens,
    value.outputTokens,
    value.reasoningOutputTokens,
  ].every((entry) => typeof entry === 'number' && Number.isFinite(entry) && entry >= 0);
}

function findModel(models: CodexModel[], requested: string): CodexModel | undefined {
  const normalized = requested.toLowerCase();
  const idMatch = models.find((model) => model.id.toLowerCase() === normalized);
  if (idMatch) {
    return cloneModel(idMatch);
  }
  const runtimeMatches = models.filter((model) => model.model.toLowerCase() === normalized);
  return runtimeMatches.length === 1 && runtimeMatches[0]
    ? cloneModel(runtimeMatches[0])
    : undefined;
}

function cloneModel(model: CodexModel): CodexModel {
  return {
    ...model,
    supportedReasoningEfforts: model.supportedReasoningEfforts.map((effort) => ({ ...effort })),
    inputModalities: model.inputModalities ? [...model.inputModalities] : undefined,
  };
}
