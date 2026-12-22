import { createReadStream } from 'node:fs';
import { appendFile, mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

const COMPACT_FLUSH_THRESHOLD_CHARS = 65_536;

async function writeAll(handle: FileHandle, text: string): Promise<void> {
  const buf = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
    if (bytesWritten <= 0) {
      throw new Error('Short write while compacting cache');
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

  async initialize(): Promise<void> {
    this.values.clear();
    this.diskEntries = 0;
    this.needsLeadingNewline = false;
    this.nextCompactAt = this.maxEntries * 2;
    if (!this.persistent) {
      return;
    }
    await mkdir(path.dirname(this.filePath), { recursive: true });
    let handle: FileHandle | undefined;
    try {
      handle = await open(this.filePath, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      return;
    }

    try {
      const info = await handle.stat();
      if (info.size > 0) {
        const lastByte = Buffer.allocUnsafe(1);
        const { bytesRead } = await handle.read(lastByte, 0, 1, info.size - 1);
        this.needsLeadingNewline = bytesRead === 1 && lastByte[0] !== 0x0a;
      }
    } finally {
      await handle.close();
    }

    const stream = createReadStream(this.filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (!line.trim()) {
          continue;
        }
        try {
          const record = JSON.parse(line) as CacheRecord;
          if (typeof record.key === 'string' && typeof record.value === 'string') {
            this.values.delete(record.key);
            this.values.set(record.key, record.value);
            this.trim();
            this.diskEntries += 1;
          }
        } catch {
          // Ignore a truncated final line after an interrupted append.
        }
      }
    } finally {
      rl.close();
      stream.destroy();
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
      try {
        await appendFile(this.filePath, prefix + JSON.stringify(record) + '\n', {
          encoding: 'utf8',
          mode: 0o600,
        });
      } catch (error) {
        this.needsLeadingNewline = true;
        throw error;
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
    const tempPath = this.filePath + '.tmp';
    const now = new Date().toISOString();
    let handle: FileHandle | undefined;
    try {
      handle = await open(tempPath, 'w', 0o600);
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
      await rm(tempPath, { force: true }).catch(() => undefined);
      return false;
    }
  }
}
