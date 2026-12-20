export type TransportErrorKind =
  | "dns"
  | "connection_refused"
  | "connect_timeout"
  | "request_timeout"
  | "network_reset"
  | "aborted";

export class XMNoteError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class TransportError extends XMNoteError {
  public readonly kind: TransportErrorKind;
  public readonly status = 0;
  public readonly endpoint: string;
  public readonly afterSend: boolean;

  constructor(
    kind: TransportErrorKind,
    endpoint: string,
    message: string,
    options?: { afterSend?: boolean; cause?: unknown },
  ) {
    super(message, { cause: options?.cause });
    this.kind = kind;
    this.endpoint = endpoint;
    this.afterSend = options?.afterSend ?? false;
  }
}

export class HttpStatusError extends XMNoteError {
  public readonly status: number;
  public readonly endpoint: string;
  public readonly responseBody: string;

  constructor(
    status: number,
    endpoint: string,
    responseBody: string,
    message?: string,
  ) {
    super(message ?? `HTTP ${status} from ${endpoint}`);
    this.status = status;
    this.endpoint = endpoint;
    this.responseBody = responseBody;
  }
}

export class BusinessCodeError extends XMNoteError {
  public readonly businessCode: number;
  public readonly businessMessage: string;
  public readonly httpStatus: number;
  public readonly endpoint: string;

  constructor(
    businessCode: number,
    businessMessage: string,
    httpStatus: number,
    endpoint: string,
  ) {
    super(
      `XMNote business error ${businessCode}: ${businessMessage || "unknown"}`,
    );
    this.businessCode = businessCode;
    this.businessMessage = businessMessage;
    this.httpStatus = httpStatus;
    this.endpoint = endpoint;
  }

  public isNotFound(): boolean {
    return this.businessCode === 40002;
  }

  public isImageQuotaExceeded(): boolean {
    return this.businessCode === 40007;
  }
}

export class DualEndpointOfflineError extends XMNoteError {
  public readonly endpoints: string[];
  public readonly causes: unknown[];

  constructor(endpoints: string[], causes: unknown[]) {
    super(
      `All configured XMNote endpoints are unreachable: ${endpoints.join(", ")}`,
    );
    this.endpoints = endpoints;
    this.causes = causes;
  }
}

export class WriteAmbiguityError extends XMNoteError {
  public readonly operation: string;
  public readonly primaryEndpoint: string;
  public readonly fallbackEndpoint?: string;

  constructor(
    operation: string,
    primaryEndpoint: string,
    fallbackEndpoint?: string,
    cause?: unknown,
  ) {
    super(
      `Write operation "${operation}" lost connection after dispatch to ${primaryEndpoint}; aborted replay to avoid duplicates`,
      { cause },
    );
    this.operation = operation;
    this.primaryEndpoint = primaryEndpoint;
    this.fallbackEndpoint = fallbackEndpoint;
  }
}

export class ValidationError extends XMNoteError {}

/**
 * Only transport-layer errors (status === 0 and not AbortError) are eligible
 * for switching from the primary endpoint to the fallback endpoint.
 * HTTP 4xx/5xx and XMNote business codes (including 40002, 40007) NEVER trigger failover.
 */
export function isFailoverEligibleError(err: unknown): boolean {
  if (!(err instanceof TransportError)) {
    return false;
  }
  return err.status === 0 && err.kind !== "aborted";
}
