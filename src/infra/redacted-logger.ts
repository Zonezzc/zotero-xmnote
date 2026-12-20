export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogSink {
  write(level: LogLevel, line: string): void;
}

const SENSITIVE_KEY_PATTERN =
  /^(access[-_]?code|x-xmnote-access-code|authorization|password|token|secret)$/i;

const HEADER_VALUE_PATTERN =
  /((?:x-xmnote-access-code|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi;

const FIELD_VALUE_PATTERN =
  /(["']?(?:accessCode|access_code|authorization|password|token|secret)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi;

const QUERY_PARAM_PATTERN =
  /([?&](?:accessCode|access_code|authorization|token|secret)=)[^&#\s]+/gi;

function defaultLogSink(): LogSink {
  return {
    write(level: LogLevel, line: string): void {
      if (typeof Zotero !== "undefined" && typeof Zotero.debug === "function") {
        Zotero.debug(`[zotero-xmnote:${level}] ${line}`);
        return;
      }
      if (level === "error") {
        console.error(`[zotero-xmnote:${level}] ${line}`);
      } else if (level === "warn") {
        console.warn(`[zotero-xmnote:${level}] ${line}`);
      } else {
        console.log(`[zotero-xmnote:${level}] ${line}`);
      }
    },
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Logger that redacts configured access codes, auth headers, and sensitive fields
 * across strings, nested objects, arrays, and Error objects/stacks.
 */
export class RedactedLogger {
  private readonly sink: LogSink;
  private secretProvider: () => string[] = () => [];

  constructor(options?: { sink?: LogSink; secretProvider?: () => string[] }) {
    this.sink = options?.sink ?? defaultLogSink();
    if (options?.secretProvider) {
      this.secretProvider = options.secretProvider;
    }
  }

  public setSecretProvider(provider: () => string[]): void {
    this.secretProvider = provider;
  }

  public redactString(input: string): string {
    let output = input;
    const secrets = this.secretProvider()
      .map((s) => s.trim())
      .filter((s) => s.length >= 4)
      .sort((a, b) => b.length - a.length);

    for (const secret of secrets) {
      const pattern = new RegExp(escapeRegExp(secret), "g");
      output = output.replace(pattern, "***");
    }

    output = output.replace(HEADER_VALUE_PATTERN, "$1***");
    output = output.replace(FIELD_VALUE_PATTERN, "$1***");
    output = output.replace(QUERY_PARAM_PATTERN, "$1***");
    return output;
  }

  public redactValue(value: unknown, seen = new WeakSet<object>()): unknown {
    if (typeof value === "string") {
      return this.redactString(value);
    }
    if (
      value === null ||
      value === undefined ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      return value;
    }
    if (typeof value === "bigint") {
      return value.toString();
    }
    if (value instanceof Error) {
      const serialized: Record<string, unknown> = {
        name: value.name,
        message: this.redactString(value.message),
      };
      if (value.stack) {
        serialized.stack = this.redactString(value.stack);
      }
      if ("status" in value && typeof value.status === "number") {
        serialized.status = value.status;
      }
      if ("businessCode" in value && typeof value.businessCode === "number") {
        serialized.businessCode = value.businessCode;
      }
      if ("cause" in value && value.cause !== undefined) {
        serialized.cause = this.redactValue(value.cause, seen);
      }
      return serialized;
    }
    if (typeof value !== "object") {
      return this.redactString(String(value));
    }
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => this.redactValue(item, seen));
    }
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        result[key] = "***";
      } else {
        result[key] = this.redactValue(entry, seen);
      }
    }
    return result;
  }

  public debug(message: string, ...meta: unknown[]): void {
    this.emit("debug", message, meta);
  }

  public info(message: string, ...meta: unknown[]): void {
    this.emit("info", message, meta);
  }

  public warn(message: string, ...meta: unknown[]): void {
    this.emit("warn", message, meta);
  }

  public error(message: string, ...meta: unknown[]): void {
    this.emit("error", message, meta);
  }

  private emit(level: LogLevel, message: string, meta: unknown[]): void {
    const safeMsg = this.redactString(message);
    if (meta.length === 0) {
      this.sink.write(level, safeMsg);
      return;
    }
    const safeMeta = meta.map((item) => {
      const redacted = this.redactValue(item);
      if (typeof redacted === "string") {
        return redacted;
      }
      try {
        return JSON.stringify(redacted);
      } catch {
        return "[Unserializable]";
      }
    });
    this.sink.write(level, `${safeMsg} ${safeMeta.join(" ")}`);
  }
}
