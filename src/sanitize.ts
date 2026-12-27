const OS_ERROR_CODES = new Set([
  'ENOENT',
  'EACCES',
  'EPERM',
  'EISDIR',
  'ENOTDIR',
  'ENOSPC',
  'EROFS',
  'EEXIST',
  'EMFILE',
  'ENFILE',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'MODULE_NOT_FOUND',
  'ERR_MODULE_NOT_FOUND',
]);

const ANSI_ESCAPE_PATTERN =
  /(?:\x1B\[|\u009B)[0-?]*[ -/]*[@-~]|(?:\x1B\]|\u009D)[^\u0007\x1B\u009C\u009D]*(?:\u0007|\x1B\\|\u009C)/g;
const CONTROL_CHARS_EXCEPT_NEWLINE_TAB_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const AUTHORIZATION_HEADER_PATTERN = /Authorization:[ \t]*[^\r\n]+/gi;
const BEARER_TOKEN_PATTERN = /\bBearer[ \t]+[^\s"'`,;)}\]]+/gi;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const API_KEY_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/g;
const STACK_FRAME_PATTERN = /\r?\n[ \t]+at[ \t]+[\s\S]*$/;
// Star-height 1 patterns with pairwise-disjoint branch starts keep spaced directory
// redaction strictly linear O(N) without swallowing prose after the final segment.
const WINDOWS_DRIVE_PATH_PATTERN =
  /(^|[^A-Za-z0-9_])[A-Za-z]:(?:\\(?:[^\s\\/"'`,;}\]:](?:[^\s\\/"'`,;}\]:]| [^\s\\/"'`,;}\]:]|\\[^\s\\/"'`,;}\]:])*\\[^\s"'`,;)}\]]*|[^\s"'`,;)}\]]+)|\/(?:[^\s\\/"'`,;}\]:](?:[^\s\\/"'`,;}\]:]| [^\s\\/"'`,;}\]:]|\/[^\s\\/"'`,;}\]:])*\/[^\s"'`,;)}\]]*|[^\s"'`,;)}\]]+))/g;
const UNC_PATH_PATTERN =
  /(^|[^\\])\\\\(?:[^\s\\/"'`,;}\]:](?:[^\s\\/"'`,;}\]:]| [^\s\\/"'`,;}\]:]|\\[^\s\\/"'`,;}\]:])*\\[^\s"'`,;)}\]]*|[^\s\\"'`,;)}\]][^\s"'`,;)}\]]*)/g;
const FILE_UNC_PATH_PATTERN =
  /(^|[\s"'`(=:,;\[{])file:\/\/+(?!\/)(?:[^\s\\/"'`,;)}\][{@?#]+@(?:\[[^\s\\/"'`,;)}\][{@?#]+\]|[^\s\\/"'`,;)}\]:\[@]+)|(?!localhost(?:[:\/]|$))(?:\[[^\s\\/"'`,;)}\][{@?#]+\]|[^\s\\/"'`,;)}\]:\[@]+))(?::\d+)?\/(?:[^\s\\/"'`,;)}\]:](?:[^\s\\/"'`,;)}\]:]| [^\s\\/"'`,;)}\]:]|\/[^\s\\/"'`,;)}\]:])*\/[^\s"'`,;)}\]]*|[^\s"'`,;)}\]]+)/gi;
const POSIX_SENSITIVE_PATH_PATTERN =
  /(^|[\s"'`(=:,;\[{])(?:[Ff][Ii][Ll][Ee]:\/\/+(?:(?:[^\s\\/"'`,;)}\][{@?#]+@)?(?:[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt]|\[[^\s\\/"'`,;)}\][{@?#]+\])(?::\d+)?)?)?\/(?:Users|home|var|tmp|etc|opt|proc|root|private\/(?:var|tmp)|mnt\/[A-Za-z])\/(?:[^\s\\/"'`,;)}\]:](?:[^\s\\/"'`,;)}\]:]| [^\s\\/"'`,;)}\]:]|\/[^\s\\/"'`,;)}\]:])*\/[^\s"'`,;)}\]]*|[^\s"'`,;)}\]]+)/g;

function stripEscapesAndControls(text: string): string {
  return text
    .replace(ANSI_ESCAPE_PATTERN, '')
    .replace(CONTROL_CHARS_EXCEPT_NEWLINE_TAB_PATTERN, '');
}

export interface RedactOptions {
  preserveNewlines?: boolean;
}

/**
 * Redacts bearer tokens, API keys, JWTs, literal secrets, and control/ANSI escapes from text.
 */
export function redactSensitiveText(
  text: string,
  extraSecrets: readonly string[] = [],
  options: RedactOptions = {},
): string {
  let sanitized = stripEscapesAndControls(text);
  const secrets = [...new Set(extraSecrets.filter((secret) => secret.length > 0))].sort(
    (left, right) => right.length - left.length,
  );
  for (const secret of secrets) {
    sanitized = sanitized.split(secret).join('[REDACTED]');
  }

  sanitized = sanitized
    .replace(AUTHORIZATION_HEADER_PATTERN, 'Authorization: [REDACTED]')
    .replace(BEARER_TOKEN_PATTERN, 'Bearer [REDACTED]')
    .replace(JWT_PATTERN, '[REDACTED]')
    .replace(API_KEY_PATTERN, '[REDACTED]');

  if (options.preserveNewlines) {
    return sanitized.trim();
  }
  return sanitized
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
}

/**
 * Sanitizes errors for HTTP/SSE/health output, hiding OS/filesystem failures, local paths,
 * stack frames, and secrets while preserving safe operational messages.
 */
export function sanitizePublicErrorMessage(
  error: unknown,
  extraSecrets: readonly string[] = [],
): string {
  if (isOsOrFilesystemError(error)) {
    return 'Internal server error';
  }

  const raw = stripEscapesAndControls(error instanceof Error ? error.message : String(error));
  const withoutStack = raw.replace(STACK_FRAME_PATTERN, '');
  const withoutPaths = withoutStack
    .replace(WINDOWS_DRIVE_PATH_PATTERN, '$1[path]')
    .replace(UNC_PATH_PATTERN, '$1[path]')
    .replace(FILE_UNC_PATH_PATTERN, '$1[path]')
    .replace(POSIX_SENSITIVE_PATH_PATTERN, '$1[path]');

  const cleaned = redactSensitiveText(withoutPaths, extraSecrets);
  if (!cleaned) {
    return 'Internal server error';
  }
  if (cleaned.length > 500) {
    return cleaned.slice(0, 497) + '...';
  }
  return cleaned;
}

function isOsOrFilesystemError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const errno = error as NodeJS.ErrnoException;
  if (typeof errno.syscall === 'string' && errno.syscall.length > 0) {
    return true;
  }
  return typeof errno.code === 'string' && OS_ERROR_CODES.has(errno.code);
}
