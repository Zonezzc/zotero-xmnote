import {
  BusinessCodeError,
  DualEndpointOfflineError,
  HttpStatusError,
  isFailoverEligibleError,
  TransportError,
  ValidationError,
  WriteAmbiguityError,
} from "../domain/errors";
import type { XMNoteAccessAuthInfo, XMNoteEnvelope } from "../domain/models";
import type { HttpMethod, HttpTransport } from "./http-transport";
import type { RedactedLogger } from "./redacted-logger";

export interface EndpointConfig {
  primaryBaseUrl: string;
  fallbackBaseUrl: string;
  accessCode: string;
  connectTimeoutMs: number;
  requestTimeoutMs: number;
  uploadTimeoutMs: number;
}

export interface JsonRequestSpec<T> {
  method: HttpMethod;
  path: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs?: number;
  authenticated?: boolean;
  signal?: AbortSignal;
  operationName?: string;
  /**
   * Required for non-idempotent POST/PATCH/PUT writes to avoid blindly replaying
   * a write on the fallback endpoint after a post-dispatch transport failure.
   * Return the existing server entity if reconciliation proves the write landed,
   * or `undefined` if reconciliation confirms the write did NOT land.
   */
  reconcileAfterWriteFailure?: (
    readFromFallback: <R>(path: string) => Promise<R>,
  ) => Promise<T | undefined>;
}

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function isEnvelope(value: unknown): value is XMNoteEnvelope<unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    "code" in value &&
    typeof (value as Record<string, unknown>).code === "number"
  );
}

/**
 * Dual-endpoint failover controller with strict error-code boundaries:
 * - Pre-flight probe per sync session via unauthenticated GET /api/v1/settings/access-auth.
 * - Switches to fallback ONLY on transport-layer failures (status === 0, non-AbortError).
 * - NEVER switches on HTTP 4xx/5xx or XMNote business codes (code !== 200).
 * - Write-after-send ambiguity guard requires reconciling on fallback before replaying writes.
 */
export class EndpointFailoverController {
  private readonly transport: HttpTransport;
  private readonly logger: RedactedLogger;
  private config: EndpointConfig;
  private activeEndpoint: string | null = null;
  private accessAuthHeaderName = "X-XMNote-Access-Code";

  constructor(options: {
    config: EndpointConfig;
    transport: HttpTransport;
    logger: RedactedLogger;
  }) {
    this.transport = options.transport;
    this.logger = options.logger;
    this.config = {
      ...options.config,
      primaryBaseUrl: normalizeBaseUrl(options.config.primaryBaseUrl),
      fallbackBaseUrl: normalizeBaseUrl(options.config.fallbackBaseUrl),
    };
  }

  public updateConfig(next: EndpointConfig): void {
    this.config = {
      ...next,
      primaryBaseUrl: normalizeBaseUrl(next.primaryBaseUrl),
      fallbackBaseUrl: normalizeBaseUrl(next.fallbackBaseUrl),
    };
    this.activeEndpoint = null;
  }

  public getConfiguredEndpoints(): string[] {
    const list: string[] = [];
    if (this.config.primaryBaseUrl) {
      list.push(this.config.primaryBaseUrl);
    }
    if (
      this.config.fallbackBaseUrl &&
      this.config.fallbackBaseUrl !== this.config.primaryBaseUrl
    ) {
      list.push(this.config.fallbackBaseUrl);
    }
    return list;
  }

  public getActiveEndpoint(): string | null {
    return this.activeEndpoint;
  }

  public getAccessAuthHeaderName(): string {
    return this.accessAuthHeaderName;
  }

  public getUploadTimeoutMs(): number {
    return this.config.uploadTimeoutMs;
  }

  public resetSession(): void {
    this.activeEndpoint = null;
  }

  /**
   * Pre-flight session probe via unauthenticated GET /api/v1/settings/access-auth.
   * Total connect budget is bounded by endpoints.length * connectTimeoutMs (<= 8s default).
   */
  public async probeAndSelectEndpoint(
    signal?: AbortSignal,
  ): Promise<{ endpoint: string; auth: XMNoteAccessAuthInfo }> {
    const endpoints = this.getConfiguredEndpoints();
    if (endpoints.length === 0) {
      throw new ValidationError("No XMNote endpoint URL configured");
    }

    const causes: unknown[] = [];
    for (let i = 0; i < endpoints.length; i++) {
      const endpoint = endpoints[i];
      try {
        const auth = await this.dispatchJson<XMNoteAccessAuthInfo>(endpoint, {
          method: "GET",
          path: "/api/v1/settings/access-auth",
          timeoutMs: this.config.connectTimeoutMs,
          authenticated: false,
          signal,
        });
        this.activeEndpoint = endpoint;
        if (auth && typeof auth.headerName === "string" && auth.headerName) {
          this.accessAuthHeaderName = auth.headerName;
        }
        if (i > 0) {
          this.logger.warn(
            "Primary endpoint unreachable; switched to fallback",
            {
              activeEndpoint: endpoint,
            },
          );
        } else {
          this.logger.info("Selected primary XMNote endpoint", {
            activeEndpoint: endpoint,
          });
        }
        return { endpoint, auth };
      } catch (error) {
        if (!isFailoverEligibleError(error)) {
          throw error;
        }
        causes.push(error);
        this.logger.warn("Endpoint probe transport failure", {
          endpoint,
          error,
        });
      }
    }

    this.activeEndpoint = null;
    throw new DualEndpointOfflineError(endpoints, causes);
  }

  public async requestJson<T>(spec: JsonRequestSpec<T>): Promise<T> {
    const endpoints = this.getConfiguredEndpoints();
    if (endpoints.length === 0) {
      throw new ValidationError("No XMNote endpoint URL configured");
    }

    const current = this.activeEndpoint ?? endpoints[0];
    const fallback = endpoints.find((e) => e !== current);

    try {
      const data = await this.dispatchJson<T>(current, spec);
      this.activeEndpoint = current;
      return data;
    } catch (error) {
      if (!isFailoverEligibleError(error)) {
        throw error;
      }

      if (!fallback) {
        throw new DualEndpointOfflineError([current], [error]);
      }

      const isWrite = spec.method !== "GET";
      const transportErr = error as TransportError;

      // Write-after-send ambiguity guard: never blindly replay writes on fallback.
      if (isWrite && transportErr.afterSend) {
        this.logger.warn(
          "Write lost transport connection after dispatch; switching to fallback for reconciliation",
          {
            method: spec.method,
            path: spec.path,
            primaryEndpoint: current,
            fallbackEndpoint: fallback,
          },
        );
        this.activeEndpoint = fallback;

        if (!spec.reconcileAfterWriteFailure) {
          throw new WriteAmbiguityError(
            spec.operationName ?? `${spec.method} ${spec.path}`,
            current,
            fallback,
            error,
          );
        }

        try {
          const reconciled = await spec.reconcileAfterWriteFailure(
            <R>(readPath: string) =>
              this.dispatchJson<R>(fallback, {
                method: "GET",
                path: readPath,
                timeoutMs: this.config.requestTimeoutMs,
                authenticated: true,
                signal: spec.signal,
              }),
          );

          if (reconciled !== undefined) {
            this.logger.info(
              "Reconciliation confirmed write landed on server; skipped replay",
              { path: spec.path },
            );
            return reconciled;
          }

          this.logger.info(
            "Reconciliation confirmed write did not land; dispatching once on fallback",
            { path: spec.path, fallbackEndpoint: fallback },
          );
          return await this.dispatchJson<T>(fallback, spec);
        } catch (fallbackError) {
          if (isFailoverEligibleError(fallbackError)) {
            throw new DualEndpointOfflineError(
              [current, fallback],
              [error, fallbackError],
            );
          }
          throw fallbackError;
        }
      }

      // Safe failover for GET or pre-send connection failures (DNS / connection refused)
      this.logger.warn(
        "Transport failure before response; switching to fallback endpoint",
        {
          method: spec.method,
          path: spec.path,
          from: current,
          to: fallback,
        },
      );
      try {
        const data = await this.dispatchJson<T>(fallback, spec);
        this.activeEndpoint = fallback;
        return data;
      } catch (fallbackError) {
        if (isFailoverEligibleError(fallbackError)) {
          throw new DualEndpointOfflineError(
            [current, fallback],
            [error, fallbackError],
          );
        }
        throw fallbackError;
      }
    }
  }

  private async dispatchJson<T>(
    endpoint: string,
    spec: JsonRequestSpec<T>,
  ): Promise<T> {
    const url = `${endpoint}${spec.path}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(spec.headers ?? {}),
    };
    const authenticated = spec.authenticated !== false;
    if (authenticated && this.config.accessCode) {
      headers[this.accessAuthHeaderName] = this.config.accessCode;
    }
    const hasContentType = Object.keys(headers).some(
      (k) => k.toLowerCase() === "content-type",
    );
    if (typeof spec.body === "string" && !hasContentType) {
      headers["Content-Type"] = "application/json";
    }

    const response = await this.transport.send({
      method: spec.method,
      url,
      endpoint,
      headers,
      body: spec.body,
      timeoutMs: spec.timeoutMs ?? this.config.requestTimeoutMs,
      signal: spec.signal,
    });

    if (response.status < 200 || response.status >= 300) {
      throw new HttpStatusError(response.status, endpoint, response.text);
    }

    let parsed: unknown;
    try {
      parsed = response.text ? JSON.parse(response.text) : {};
    } catch {
      throw new HttpStatusError(
        response.status,
        endpoint,
        response.text,
        `Invalid JSON response from ${endpoint}${spec.path}`,
      );
    }

    if (!isEnvelope(parsed)) {
      throw new BusinessCodeError(
        -1,
        "Malformed XMNote response envelope",
        response.status,
        endpoint,
      );
    }

    if (parsed.code !== 200) {
      throw new BusinessCodeError(
        parsed.code,
        typeof parsed.msg === "string" ? parsed.msg : "",
        response.status,
        endpoint,
      );
    }

    return parsed.data as T;
  }
}
