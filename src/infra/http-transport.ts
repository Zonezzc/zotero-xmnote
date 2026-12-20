import { TransportError, type TransportErrorKind } from "../domain/errors";

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT";

export interface HttpRequestOptions {
  method: HttpMethod;
  url: string;
  endpoint: string;
  headers?: Record<string, string>;
  body?: string | FormData;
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
      const headers: Record<string, string> = { ...(options.headers ?? {}) };
      const isFormData =
        typeof FormData !== "undefined" && options.body instanceof FormData;
      if (isFormData) {
        // Let Gecko synthesize the multipart boundary header automatically.
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === "content-type") {
            delete headers[key];
          }
        }
      }

      const xhr = await Zotero.HTTP.request(options.method, options.url, {
        headers,
        // Zotero.HTTP.request forwards FormData directly to Gecko's HTTP channel.
        body: options.body as unknown as string | Uint8Array | undefined,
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
        const isWrite = options.method !== "GET";
        throw new TransportError(
          isWrite ? "request_timeout" : "network_reset",
          options.endpoint,
          `Transport failure (status 0) from ${options.endpoint}`,
          { afterSend: isWrite },
        );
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
        typeof error.xmlhttp.status === "number" &&
        error.xmlhttp.status > 0
      ) {
        const x = error.xmlhttp as { status: number; responseText?: string };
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
