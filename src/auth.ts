import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';

export interface LocalAuth {
  token: string | null;
  tokenFile: string;
  created: boolean;
}

const MIN_TOKEN_LENGTH = 32;
const HARDLINK_FALLBACK_CODES = new Set(['EPERM', 'EXDEV', 'ENOTSUP', 'ENOSYS']);

export async function loadLocalAuth(tokenFile: string, noAuth: boolean): Promise<LocalAuth> {
  if (noAuth) {
    return { token: null, tokenFile, created: false };
  }

  const fromEnvironment = (
    process.env.CODEX_BRIDGE_TOKEN ?? process.env.CODEX_TRANSLATOR_TOKEN
  )?.trim();
  if (fromEnvironment) {
    if (/[\u0000-\u001F\u007F]/.test(fromEnvironment)) {
      throw new Error('CODEX_BRIDGE_TOKEN must not contain control characters');
    }
    return { token: fromEnvironment, tokenFile, created: false };
  }

  await mkdir(path.dirname(tokenFile), { recursive: true });
  try {
    return { token: await readValidatedTokenFile(tokenFile), tokenFile, created: false };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw error;
    }
  }

  const token = randomBytes(32).toString('hex');
  const tempFile = tokenFile + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    await writeExclusiveFile(tempFile, token + '\n');
    try {
      await link(tempFile, tokenFile);
      return { token, tokenFile, created: true };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return { token: await readValidatedTokenFile(tokenFile), tokenFile, created: false };
      }
      if (!code || !HARDLINK_FALLBACK_CODES.has(code)) {
        throw error;
      }
    }
  } finally {
    await unlink(tempFile).catch(() => undefined);
  }

  try {
    await writeExclusiveFile(tokenFile, token + '\n');
    return { token, tokenFile, created: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
    return { token: await readValidatedTokenFile(tokenFile), tokenFile, created: false };
  }
}

export function tokenMatches(expected: string | null, authorization: string | undefined): boolean {
  if (expected === null) {
    return true;
  }
  if (expected.length === 0 || typeof authorization !== 'string') {
    return false;
  }
  const spaceIndex = authorization.indexOf(' ');
  if (spaceIndex <= 0 || authorization.slice(0, spaceIndex).toLowerCase() !== 'bearer') {
    return false;
  }
  const actual = authorization.slice(spaceIndex + 1);
  if (actual.length === 0) {
    return false;
  }
  const expectedDigest = createHash('sha256').update(expected).digest();
  const actualDigest = createHash('sha256').update(actual).digest();
  return timingSafeEqual(expectedDigest, actualDigest);
}

async function readValidatedTokenFile(tokenFile: string): Promise<string> {
  const token = (await readFile(tokenFile, 'utf8')).trim();
  if (token.length < MIN_TOKEN_LENGTH || /[\u0000-\u001F\u007F]/.test(token)) {
    throw new Error('Local token file is invalid: ' + tokenFile);
  }
  return token;
}

async function writeExclusiveFile(filePath: string, content: string): Promise<void> {
  const handle = await open(filePath, 'wx', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
  } finally {
    await handle.close();
  }
}
