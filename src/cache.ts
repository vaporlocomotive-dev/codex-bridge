import { mkdir, readFile, appendFile, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';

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
    let contents = '';
    try {
      contents = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      return;
    }

    this.needsLeadingNewline = contents.length > 0 && !contents.endsWith('\n');
    for (const line of contents.split(/\r?\n/)) {
      if (!line.trim()) {
        continue;
      }
      try {
        const record = JSON.parse(line) as CacheRecord;
        if (typeof record.key === 'string' && typeof record.value === 'string') {
          this.values.delete(record.key);
          this.values.set(record.key, record.value);
          this.diskEntries += 1;
        }
      } catch {
        // Ignore a truncated final line after an interrupted append.
      }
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
    const contents = Array.from(values, ([key, value]) =>
      JSON.stringify({ key, value, createdAt: now }),
    ).join('\n') + '\n';
    try {
      await writeFile(tempPath, contents, { encoding: 'utf8', mode: 0o600 });
      await rename(tempPath, this.filePath);
      return true;
    } catch {
      await rm(tempPath, { force: true }).catch(() => undefined);
      return false;
    }
  }
}
