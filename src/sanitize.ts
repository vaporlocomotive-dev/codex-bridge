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

const CSI_ESCAPE_PATTERN = /(?:\x1B\[|\u009B)[0-?]*[ -/]*[@-~]/g;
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
const POSIX_SENSITIVE_PATH_PATTERN =
  /(^|[\s"'`(=:,;\[{<])\/(?:Users|home|var|tmp|etc|opt|proc|root|private\/(?:var|tmp)|mnt\/[A-Za-z])\/(?:[^\s\\/"'`,;)}\]:>](?:[^\s\\/"'`,;)}\]:>]| [^\s\\/"'`,;)}\]:>]|\/[^\s\\/"'`,;)}\]:>])*\/[^\s"'`,;)}\]>]*|[^\s"'`,;)}\]>]+)/g;
const FILE_URI_LEAD_PATTERN = /[\s"'`(=:,;\[{<]/;
const FILE_URI_HOST_PORT_BRACKET_PATTERN = /^\[[^\s\\/"'`,;)}\][{@?#]+\](?::\d*)?$/;
const FILE_URI_HOST_PORT_PLAIN_PATTERN = /^[^\s\\/"'`,;)}\]:\[@]+(?::\d*)?$/;
const FILE_URI_PATH_PATTERN =
  /[\\/](?:[A-Za-z]:[\\/])?(?:[^\s\\/"'`,;)}\]:>](?:[^\s\\/"'`,;)}\]:>]| [^\s\\/"'`,;)}\]:>]|[\\/][^\s\\/"'`,;)}\]:>])*[\\/][^\s"'`,;)}\]>]*|[^\s"'`,;)}\]>]+)/y;
const POSIX_SENSITIVE_ROOT_PATTERN =
  /[\\/](?:Users|home|var|tmp|etc|opt|proc|root|private[\\/](?:var|tmp)|mnt[\\/][A-Za-z])[\\/]/y;
const WINDOWS_DRIVE_ROOT_PATTERN = /[\\/][A-Za-z]:[\\/]/y;

/**
 * Strips terminated ECMA-48 control strings (OSC with BEL/ST; DCS, SOS, PM, APC with ST)
 * in strictly linear O(N) time, including malformed or nested introducers on the same line.
 */
function stripControlStrings(text: string): string {
  let result = '';
  let lastCopied = 0;
  let i = 0;
  let noOscTermUntil = -1;
  let noStTermUntil = -1;

  while (i < text.length) {
    const code = text.charCodeAt(i);
    let bodyStart = -1;
    let allowBel = false;

    if (code === 0x9d) {
      bodyStart = i + 1;
      allowBel = true;
    } else if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      bodyStart = i + 1;
    } else if (code === 0x1b && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next === 0x5d) {
        bodyStart = i + 2;
        allowBel = true;
      } else if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        bodyStart = i + 2;
      }
    }

    if (bodyStart === -1) {
      i += 1;
      continue;
    }

    const noTermLimit = allowBel ? noOscTermUntil : noStTermUntil;
    if (bodyStart < noTermLimit) {
      i += 1;
      continue;
    }

    let j = bodyStart;
    let end = -1;
    while (j < text.length) {
      const ch = text.charCodeAt(j);
      if (ch === 0x0a || ch === 0x0d) {
        break;
      }
      if (allowBel && ch === 0x07) {
        end = j + 1;
        break;
      }
      if (ch === 0x9c) {
        end = j + 1;
        break;
      }
      if (ch === 0x1b && j + 1 < text.length && text.charCodeAt(j + 1) === 0x5c) {
        end = j + 2;
        break;
      }
      j += 1;
    }

    if (end !== -1) {
      result += text.slice(lastCopied, i);
      lastCopied = end;
      i = end;
    } else {
      if (allowBel) {
        noOscTermUntil = j;
      } else {
        noStTermUntil = j;
      }
      i += 1;
    }
  }

  return lastCopied === 0 ? text : result + text.slice(lastCopied);
}

function stripEscapesAndControls(text: string): string {
  return stripControlStrings(text)
    .replace(CSI_ESCAPE_PATTERN, '')
    .replace(CONTROL_CHARS_EXCEPT_NEWLINE_TAB_PATTERN, '');
}

function isFileSchemeAt(text: string, index: number): boolean {
  if (index + 7 > text.length) {
    return false;
  }
  return (
    (text.charCodeAt(index) | 0x20) === 0x66 && // f
    (text.charCodeAt(index + 1) | 0x20) === 0x69 && // i
    (text.charCodeAt(index + 2) | 0x20) === 0x6c && // l
    (text.charCodeAt(index + 3) | 0x20) === 0x65 && // e
    text.charCodeAt(index + 4) === 0x3a && // :
    text.charCodeAt(index + 5) === 0x2f && // /
    text.charCodeAt(index + 6) === 0x2f // /
  );
}

function matchingWrapperCloser(prevChar: string): string {
  if (prevChar === "'") return "'";
  if (prevChar === '"') return '"';
  if (prevChar === '`') return '`';
  if (prevChar === '(') return ')';
  return '';
}

function isWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c || code === 0x0b;
}

/**
 * Redacts file:// URIs in strictly linear O(N) time, supporting RFC 3986 empty ports,
 * userinfo sub-delimiters, bracketed IPv6 literals, backslash separators, and angle brackets.
 */
function redactFileUris(text: string): string {
  let result = '';
  let lastCopied = 0;
  let i = 0;

  while (i < text.length) {
    if (
      !isFileSchemeAt(text, i) ||
      (i > 0 && !FILE_URI_LEAD_PATTERN.test(text[i - 1]!))
    ) {
      i += 1;
      continue;
    }

    let authStart = i + 7;
    while (authStart < text.length && text.charCodeAt(authStart) === 0x2f) {
      authStart += 1;
    }

    const wrapperCloser = i > 0 ? matchingWrapperCloser(text[i - 1]!) : '';
    let lastAt = -1;
    let inBracket = false;
    let authEnd = authStart;

    while (authEnd < text.length) {
      const code = text.charCodeAt(authEnd);
      const ch = text[authEnd]!;
      if (
        isWhitespaceCode(code) ||
        code === 0x2f || // /
        code === 0x5c || // \
        code === 0x3f || // ?
        code === 0x23 || // #
        code === 0x22 || // "
        code === 0x60 || // `
        code === 0x3c || // <
        code === 0x3e || // >
        code === 0x7b || // {
        code === 0x7d || // }
        (wrapperCloser !== '' && ch === wrapperCloser)
      ) {
        break;
      }
      if (code === 0x5b) {
        if (inBracket) {
          break;
        }
        inBracket = true;
      } else if (code === 0x5d) {
        if (!inBracket) {
          break;
        }
        inBracket = false;
      } else if (code === 0x40 && !inBracket) {
        lastAt = authEnd;
      }
      authEnd += 1;
    }

    if (authEnd >= text.length) {
      break;
    }
    const sep = text.charCodeAt(authEnd);
    if (sep !== 0x2f && sep !== 0x5c) {
      // No nested file:// inside [authStart, authEnd) can reach a path separator before authEnd.
      i = authEnd === i ? i + 1 : authEnd;
      continue;
    }

    const hasUserinfo = lastAt !== -1;
    const hostPortStart = hasUserinfo ? lastAt + 1 : authStart;
    const hostPort = text.slice(hostPortStart, authEnd);
    const isBracketed = hostPort.startsWith('[');
    const validHostPort = isBracketed
      ? FILE_URI_HOST_PORT_BRACKET_PATTERN.test(hostPort)
      : FILE_URI_HOST_PORT_PLAIN_PATTERN.test(hostPort);
    if (!validHostPort) {
      i = authEnd;
      continue;
    }

    if (!hasUserinfo && !isBracketed) {
      const colonIdx = hostPort.indexOf(':');
      const host = colonIdx === -1 ? hostPort : hostPort.slice(0, colonIdx);
      if (host.toLowerCase() === 'localhost') {
        POSIX_SENSITIVE_ROOT_PATTERN.lastIndex = authEnd;
        WINDOWS_DRIVE_ROOT_PATTERN.lastIndex = authEnd;
        if (
          !POSIX_SENSITIVE_ROOT_PATTERN.test(text) &&
          !WINDOWS_DRIVE_ROOT_PATTERN.test(text)
        ) {
          i = authEnd;
          continue;
        }
      }
    }

    FILE_URI_PATH_PATTERN.lastIndex = authEnd;
    const pathMatch = FILE_URI_PATH_PATTERN.exec(text);
    if (!pathMatch) {
      i = authEnd;
      continue;
    }

    const matchEnd = authEnd + pathMatch[0].length;
    result += text.slice(lastCopied, i) + '[path]';
    lastCopied = matchEnd;
    i = matchEnd;
  }

  return lastCopied === 0 ? text : result + text.slice(lastCopied);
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
  const withoutPaths = redactFileUris(withoutStack)
    .replace(WINDOWS_DRIVE_PATH_PATTERN, '$1[path]')
    .replace(UNC_PATH_PATTERN, '$1[path]')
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
