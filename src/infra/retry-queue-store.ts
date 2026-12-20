import type { RedactedLogger } from "./redacted-logger";

export interface RetryQueueEntry {
  itemKey: string;
  queuedAt: number;
  reasonCode: string;
  attempts: number;
}

export interface RetryQueueFile {
  version: 2;
  entries: RetryQueueEntry[];
}

export interface RetryQueueFileIO {
  getQueuePath(): string;
  exists(path: string): Promise<boolean>;
  readUTF8(path: string): Promise<string>;
  writeUTF8(path: string, content: string): Promise<void>;
  makeDirectory(dirPath: string): Promise<void>;
}

function getParentDir(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return idx > 0 ? filePath.slice(0, idx) : ".";
}

function defaultZoteroFileIO(): RetryQueueFileIO {
  return {
    getQueuePath(): string {
      return PathUtils.join(
        Zotero.DataDirectory.dir,
        "zotero-xmnote",
        "retry-queue.json",
      );
    },
    async exists(path: string): Promise<boolean> {
      return IOUtils.exists(path);
    },
    async readUTF8(path: string): Promise<string> {
      return IOUtils.readUTF8(path);
    },
    async writeUTF8(path: string, content: string): Promise<void> {
      await IOUtils.writeUTF8(path, content, {
        tmpPath: `${path}.tmp`,
      });
    },
    async makeDirectory(dirPath: string): Promise<void> {
      await IOUtils.makeDirectory(dirPath, { createAncestors: true });
    },
  };
}

/**
 * Persists only Zotero itemKey retry entries (plus timestamps and reason codes).
 * Never persists access codes, credentials, or image binary data.
 */
export class RetryQueueStore {
  private readonly io: RetryQueueFileIO;
  private readonly logger: RedactedLogger;

  constructor(options: { logger: RedactedLogger; io?: RetryQueueFileIO }) {
    this.io = options.io ?? defaultZoteroFileIO();
    this.logger = options.logger;
  }

  public async load(): Promise<RetryQueueEntry[]> {
    const path = this.io.getQueuePath();
    if (!(await this.io.exists(path))) {
      return [];
    }
    try {
      const raw = await this.io.readUTF8(path);
      const parsed = JSON.parse(raw) as Partial<RetryQueueFile>;
      if (!Array.isArray(parsed.entries)) {
        return [];
      }
      return parsed.entries
        .filter(
          (entry): entry is RetryQueueEntry =>
            !!entry &&
            typeof entry.itemKey === "string" &&
            entry.itemKey.trim().length > 0 &&
            typeof entry.queuedAt === "number" &&
            typeof entry.reasonCode === "string" &&
            typeof entry.attempts === "number",
        )
        .map((entry) => ({
          itemKey: entry.itemKey.trim(),
          queuedAt: entry.queuedAt,
          reasonCode: entry.reasonCode,
          attempts: entry.attempts,
        }));
    } catch (error) {
      this.logger.warn(
        "Failed to parse retry-queue.json; starting empty",
        error,
      );
      return [];
    }
  }

  public async enqueue(
    itemKeys: string[],
    reasonCode: string,
    nowMs: number = Date.now(),
  ): Promise<RetryQueueEntry[]> {
    const existing = await this.load();
    const map = new Map<string, RetryQueueEntry>();
    for (const entry of existing) {
      map.set(entry.itemKey, entry);
    }
    for (const rawKey of itemKeys) {
      const itemKey = rawKey.trim();
      if (!itemKey) {
        continue;
      }
      const prev = map.get(itemKey);
      map.set(itemKey, {
        itemKey,
        queuedAt: nowMs,
        reasonCode,
        attempts: prev ? prev.attempts + 1 : 1,
      });
    }
    const next = Array.from(map.values());
    await this.save(next);
    return next;
  }

  public async remove(itemKeys: string[]): Promise<RetryQueueEntry[]> {
    const toRemove = new Set(itemKeys.map((k) => k.trim()).filter(Boolean));
    if (toRemove.size === 0) {
      return this.load();
    }
    const existing = await this.load();
    const next = existing.filter((entry) => !toRemove.has(entry.itemKey));
    await this.save(next);
    return next;
  }

  public async clear(): Promise<void> {
    await this.save([]);
  }

  private async save(entries: RetryQueueEntry[]): Promise<void> {
    const path = this.io.getQueuePath();
    await this.io.makeDirectory(getParentDir(path));
    const payload: RetryQueueFile = {
      version: 2,
      entries,
    };
    await this.io.writeUTF8(path, JSON.stringify(payload, null, 2));
  }
}
