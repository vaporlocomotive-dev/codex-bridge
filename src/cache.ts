import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

const COMPACT_FLUSH_THRESHOLD_CHARS = 65_536;
const READ_CHUNK_BYTES = 65_536;
const MAX_CACHE_LINE_BYTES = 8 * 1024 * 1024;
const NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;
const OPEN_READ_FLAGS = fsConstants.O_RDONLY | NOFOLLOW_FLAG;
const OPEN_APPEND_FLAGS =
  fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | NOFOLLOW_FLAG;
const OPEN_TEMP_WRITE_FLAGS =
  fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG;

// On Windows, fsConstants.O_NOFOLLOW is undefined (0), so POSIX O_NOFOLLOW is a no-op
// and mode 0o600 does not restrict NTFS ACLs (files inherit parent directory permissions).
// This best-effort lstat rejects existing symlinks/reparse points before open(), though
// check-then-open is not atomic on Windows without Win32 FILE_FLAG_OPEN_REPARSE_POINT.
async function assertNotSymlinkWhenNoFollowUnavailable(filePath: string): Promise<boolean> {
  if (NOFOLLOW_FLAG !== 0) {
    return true;
  }
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink()) {
      throw Object.assign(new Error('Refusing to follow cache symlink'), { code: 'ELOOP' });
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

async function writeAll(handle: FileHandle, text: string): Promise<void> {
  const buf = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
    if (bytesWritten <= 0) {
      throw new Error('Short write while writing cache');
    }
    offset += bytesWritten;
  }
}

interface CacheRecord {
  key: string;
  value: string;
  createdAt: string;
}

export class TranslationCache {
  private values = new Map<string, string>();
  private diskEntries = 0;
  private nextCompactAt: number;
  private needsLeadingNewline = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly maxEntries: number,
    private readonly persistent = true,
  ) {
    this.nextCompactAt = this.maxEntries * 2;
  }

  initialize(): Promise<void> {
    const operation = this.writeChain.catch(() => undefined).then(() => this.initializeInternal());
    this.writeChain = operation.catch(() => undefined);
    return operation;
  }

  private async initializeInternal(): Promise<void> {
    this.values.clear();
    this.diskEntries = 0;
    this.needsLeadingNewline = false;
    this.nextCompactAt = this.maxEntries * 2;
    if (!this.persistent) {
      return;
    }
    await mkdir(path.dirname(this.filePath), { recursive: true });
    if (!(await assertNotSymlinkWhenNoFollowUnavailable(this.filePath))) {
      return;
    }
    let handle: FileHandle | undefined;
    try {
      handle = await open(this.filePath, OPEN_READ_FLAGS);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      return;
    }

    const processLine = (raw: Buffer): void => {
      const end = raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.length - 1 : raw.length;
      if (end === 0) {
        return;
      }
      const line = raw.subarray(0, end).toString('utf8');
      if (!line.trim()) {
        return;
      }
      try {
        const parsed = JSON.parse(line) as unknown;
        if (
          parsed &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          Object.hasOwn(parsed, 'key') &&
          Object.hasOwn(parsed, 'value')
        ) {
          const record = parsed as Partial<CacheRecord>;
          if (typeof record.key === 'string' && typeof record.value === 'string') {
            this.values.delete(record.key);
            this.values.set(record.key, record.value);
            this.trim();
            this.diskEntries += 1;
          }
        }
      } catch {
        // Ignore a truncated final line after an interrupted append.
      }
    };

    try {
      const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      let position = 0;
      let lastByte = -1;
      let lineChunks: Buffer[] = [];
      let lineBytes = 0;
      let skippingOverlongLine = false;
      const appendSegment = (segment: Buffer): void => {
        if (skippingOverlongLine || segment.length === 0) {
          return;
        }
        if (lineBytes + segment.length > MAX_CACHE_LINE_BYTES) {
          lineChunks = [];
          lineBytes = 0;
          skippingOverlongLine = true;
          return;
        }
        lineChunks.push(Buffer.from(segment));
        lineBytes += segment.length;
      };

      while (true) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) {
          break;
        }
        lastByte = chunk[bytesRead - 1] ?? -1;
        position += bytesRead;
        let start = 0;
        while (start < bytesRead) {
          const newlineIndex = chunk.indexOf(0x0a, start);
          if (newlineIndex < 0 || newlineIndex >= bytesRead) {
            appendSegment(chunk.subarray(start, bytesRead));
            break;
          }
          const segment = chunk.subarray(start, newlineIndex);
          if (skippingOverlongLine) {
            skippingOverlongLine = false;
          } else if (lineBytes === 0) {
            if (segment.length <= MAX_CACHE_LINE_BYTES) {
              processLine(segment);
            }
          } else if (lineBytes + segment.length <= MAX_CACHE_LINE_BYTES) {
            lineChunks.push(segment);
            processLine(Buffer.concat(lineChunks, lineBytes + segment.length));
            lineChunks = [];
            lineBytes = 0;
          } else {
            lineChunks = [];
            lineBytes = 0;
          }
          start = newlineIndex + 1;
        }
      }

      if (!skippingOverlongLine && lineBytes > 0) {
        const remaining =
          lineChunks.length === 1 && lineChunks[0]
            ? lineChunks[0]
            : Buffer.concat(lineChunks, lineBytes);
        processLine(remaining);
      }
      this.needsLeadingNewline = lastByte >= 0 && lastByte !== 0x0a;
    } finally {
      await handle.close();
    }
    this.trim();
  }

  get(key: string): string | undefined {
    const value = this.values.get(key);
    if (value !== undefined) {
      this.values.delete(key);
      this.values.set(key, value);
    }
    return value;
  }

  set(key: string, value: string): Promise<void> {
    if (!this.persistent) {
      this.values.delete(key);
      this.values.set(key, value);
      this.trim();
      return Promise.resolve();
    }

    const record: CacheRecord = { key, value, createdAt: new Date().toISOString() };
    const operation = this.writeChain.catch(() => undefined).then(async () => {
      const prefix = this.needsLeadingNewline ? '\n' : '';
      let handle: FileHandle | undefined;
      try {
        await assertNotSymlinkWhenNoFollowUnavailable(this.filePath);
        handle = await open(this.filePath, OPEN_APPEND_FLAGS, 0o600);
        await writeAll(handle, prefix + JSON.stringify(record) + '\n');
      } catch (error) {
        this.needsLeadingNewline = true;
        throw error;
      } finally {
        if (handle) {
          await handle.close().catch(() => undefined);
        }
      }
      this.needsLeadingNewline = false;
      this.values.delete(key);
      this.values.set(key, value);
      this.trim();

      this.diskEntries += 1;
      if (this.diskEntries >= this.nextCompactAt) {
        const compacted = await this.compact(this.values);
        if (compacted) {
          this.needsLeadingNewline = false;
          this.diskEntries = this.values.size;
          this.nextCompactAt = Math.max(this.maxEntries * 2, this.diskEntries + this.maxEntries);
        } else {
          this.nextCompactAt = this.diskEntries + Math.max(100, Math.floor(this.maxEntries / 4));
        }
      }
    });
    this.writeChain = operation.catch(() => undefined);
    return operation;
  }

  get size(): number {
    return this.values.size;
  }

  private trim(values = this.values): void {
    while (values.size > this.maxEntries) {
      const oldest = values.keys().next().value as string | undefined;
      if (oldest === undefined) {
        return;
      }
      values.delete(oldest);
    }
  }

  private async compact(values: ReadonlyMap<string, string>): Promise<boolean> {
    const tempPath = this.filePath + '.' + randomBytes(8).toString('hex') + '.tmp';
    const now = new Date().toISOString();
    let handle: FileHandle | undefined;
    let createdTemp = false;
    try {
      handle = await open(tempPath, OPEN_TEMP_WRITE_FLAGS, 0o600);
      createdTemp = true;
      const entries = Array.from(values.entries());
      let chunk = '';
      for (const [key, value] of entries) {
        chunk += JSON.stringify({ key, value, createdAt: now }) + '\n';
        if (chunk.length >= COMPACT_FLUSH_THRESHOLD_CHARS) {
          await writeAll(handle, chunk);
          chunk = '';
        }
      }
      if (chunk.length > 0) {
        await writeAll(handle, chunk);
      }
      await handle.close();
      handle = undefined;
      await rename(tempPath, this.filePath);
      return true;
    } catch {
      if (handle) {
        await handle.close().catch(() => undefined);
      }
      if (createdTemp) {
        await rm(tempPath, { force: true }).catch(() => undefined);
      }
      return false;
    }
  }
}
