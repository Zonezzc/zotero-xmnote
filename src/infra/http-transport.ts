import { TransportError, type TransportErrorKind } from "../domain/errors";

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT";

export interface HttpRequestOptions {
  method: HttpMethod;
  url: string;
  endpoint: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface HttpResponse {
  status: number;
  text: string;
}

export interface HttpTransport {
  send(options: HttpRequestOptions): Promise<HttpResponse>;
}

/**
 * Gecko nsresult codes proving failure occurred before any request bytes were sent.
 */
export const NS_ERROR_CONNECTION_REFUSED = 0x804b000d;
export const NS_ERROR_UNKNOWN_HOST = 0x804b001e;
export const NS_ERROR_PROXY_CONNECTION_REFUSED = 0x804b0048;

export interface MultipartField {
  name: string;
  value: string;
}

export interface MultipartFilePart {
  name: string;
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface EncodedMultipartPayload {
  body: Uint8Array;
  contentType: string;
  boundary: string;
}

function generateMultipartBoundary(): string {
  const bytes = new Uint8Array(16);
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return `----xmnote-${hex}`;
}

function sanitizeHeaderParam(value: string): string {
  return value.replace(/[\r\n]/g, "").replace(/"/g, "_");
}

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * RFC 7578 `multipart/form-data` binary encoder using only `TextEncoder` and
 * `crypto.getRandomValues` (both exposed in Zotero's plugin Cu.Sandbox).
 */
export function encodeMultipartFormData(input: {
  fields: MultipartField[];
  file: MultipartFilePart;
  boundary?: string;
}): EncodedMultipartPayload {
  const boundary = input.boundary ?? generateMultipartBoundary();
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];

  for (const field of input.fields) {
    const safeName = sanitizeHeaderParam(field.name);
    chunks.push(
      encoder.encode(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${safeName}"\r\n\r\n` +
          `${field.value}\r\n`,
      ),
    );
  }

  const safeFileField = sanitizeHeaderParam(input.file.name);
  const safeFilename = sanitizeHeaderParam(input.file.filename);
  const safeMime =
    input.file.mimeType.replace(/[\r\n]/g, "").trim() ||
    "application/octet-stream";

  chunks.push(
    encoder.encode(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${safeFileField}"; filename="${safeFilename}"\r\n` +
        `Content-Type: ${safeMime}\r\n\r\n`,
    ),
  );
  chunks.push(input.file.bytes);
  chunks.push(encoder.encode(`\r\n--${boundary}--\r\n`));

  return {
    body: concatUint8Arrays(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
    boundary,
  };
}

/**
 * Classifies an `xhr.status === 0` transport failure using `xhr.channel?.status`.
 * Only known pre-connect nsresults mark write requests `afterSend: false`.
 */
export function classifyStatusZeroTransportError(input: {
  method: HttpMethod;
  endpoint: string;
  channelStatus?: number;
  cause?: unknown;
}): TransportError {
  const isWrite = input.method !== "GET";
  const nsStatus = input.channelStatus;

  if (nsStatus === NS_ERROR_CONNECTION_REFUSED) {
    return new TransportError(
      "connection_refused",
      input.endpoint,
      `Connection refused (${nsStatus}) from ${input.endpoint}`,
      { afterSend: false, cause: input.cause },
    );
  }
  if (nsStatus === NS_ERROR_UNKNOWN_HOST) {
    return new TransportError(
      "dns",
      input.endpoint,
      `Unknown host (${nsStatus}) for ${input.endpoint}`,
      { afterSend: false, cause: input.cause },
    );
  }
  if (nsStatus === NS_ERROR_PROXY_CONNECTION_REFUSED) {
    return new TransportError(
      "connection_refused",
      input.endpoint,
      `Proxy connection refused (${nsStatus}) for ${input.endpoint}`,
      { afterSend: false, cause: input.cause },
    );
  }

  return new TransportError(
    isWrite ? "request_timeout" : "network_reset",
    input.endpoint,
    `Transport failure (status 0, channel=${nsStatus ?? "unknown"}) from ${input.endpoint}`,
    { afterSend: isWrite, cause: input.cause },
  );
}

function classifyZoteroHttpError(
  error: unknown,
  method: HttpMethod,
  endpoint: string,
): TransportError {
  const message =
    error instanceof Error ? error.message : String(error ?? "Network error");
  const lower = message.toLowerCase();
  const isWrite = method !== "GET";

  let kind: TransportErrorKind = "network_reset";
  if (lower.includes("abort")) {
    kind = "aborted";
  } else if (lower.includes("timeout") || lower.includes("timed out")) {
    kind = isWrite ? "request_timeout" : "connect_timeout";
  } else if (lower.includes("refused") || lower.includes("econnrefused")) {
    kind = "connection_refused";
  } else if (
    lower.includes("dns") ||
    lower.includes("not found") ||
    lower.includes("unknown host") ||
    lower.includes("enotfound")
  ) {
    kind = "dns";
  }

  return new TransportError(kind, endpoint, message, {
    afterSend: isWrite && kind !== "dns" && kind !== "connection_refused",
    cause: error,
  });
}

function readChannelStatus(xhr: unknown): number | undefined {
  if (
    xhr &&
    typeof xhr === "object" &&
    "channel" in xhr &&
    xhr.channel &&
    typeof xhr.channel === "object" &&
    "status" in xhr.channel &&
    typeof xhr.channel.status === "number"
  ) {
    return xhr.channel.status;
  }
  return undefined;
}

/**
 * Zotero 8+ native HTTP transport powered solely by `Zotero.HTTP.request`.
 * Uses zero raw XMLHttpRequest instances and strictly forbids DELETE requests.
 */
export class ZoteroHttpTransport implements HttpTransport {
  public async send(options: HttpRequestOptions): Promise<HttpResponse> {
    if (options.signal?.aborted) {
      throw new TransportError("aborted", options.endpoint, "Request aborted");
    }

    let cancelFn: (() => void) | undefined;
    const onAbort = () => {
      try {
        cancelFn?.();
      } catch {
        // Ignore cancellation cleanup failures.
      }
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      // Preserve caller-supplied Content-Type verbatim (e.g., multipart boundary).
      const headers: Record<string, string> = { ...(options.headers ?? {}) };

      const xhr = await Zotero.HTTP.request(options.method, options.url, {
        headers,
        body: options.body,
        timeout: options.timeoutMs,
        responseType: "text",
        successCodes: false,
        noCache: true,
        errorDelayMax: 0,
        cancellerReceiver: (canceller: () => void) => {
          cancelFn = canceller;
        },
      });

      if (options.signal?.aborted) {
        throw new TransportError(
          "aborted",
          options.endpoint,
          "Request aborted",
        );
      }

      if (xhr.status === 0) {
        throw classifyStatusZeroTransportError({
          method: options.method,
          endpoint: options.endpoint,
          channelStatus: readChannelStatus(xhr),
        });
      }

      return {
        status: xhr.status,
        text: typeof xhr.responseText === "string" ? xhr.responseText : "",
      };
    } catch (error) {
      if (error instanceof TransportError) {
        throw error;
      }
      if (options.signal?.aborted) {
        throw new TransportError(
          "aborted",
          options.endpoint,
          "Request aborted",
          { cause: error },
        );
      }
      if (
        error &&
        typeof error === "object" &&
        "xmlhttp" in error &&
        error.xmlhttp &&
        typeof error.xmlhttp === "object" &&
        "status" in error.xmlhttp &&
        typeof error.xmlhttp.status === "number"
      ) {
        const x = error.xmlhttp as {
          status: number;
          responseText?: string;
          channel?: { status?: number };
        };
        if (x.status === 0) {
          throw classifyStatusZeroTransportError({
            method: options.method,
            endpoint: options.endpoint,
            channelStatus: readChannelStatus(x),
            cause: error,
          });
        }
        return {
          status: x.status,
          text: typeof x.responseText === "string" ? x.responseText : "",
        };
      }
      throw classifyZoteroHttpError(error, options.method, options.endpoint);
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }
}
