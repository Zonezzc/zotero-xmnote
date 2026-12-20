import type { RedactedLogger } from "./redacted-logger";

/**
 * Extracts normalized lowercase "host:port" (with explicit default port for http/https)
 * from a configured base URL. Supports IPv4, IPv6, and hostnames.
 */
export function extractHostPort(urlStr: string): string | null {
  const trimmed = urlStr.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname) {
      return null;
    }
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    const hostPart =
      hostname.includes(":") && !hostname.startsWith("[")
        ? `[${hostname}]`
        : hostname;
    return `${hostPart}:${port}`;
  } catch {
    return null;
  }
}

function normalizeIncomingHostPort(rawHostPort: string): string | null {
  const trimmed = rawHostPort.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith("[")) {
    const closeBracket = trimmed.indexOf("]");
    if (closeBracket === -1) {
      return null;
    }
    const host = trimmed.slice(0, closeBracket + 1);
    const rest = trimmed.slice(closeBracket + 1);
    if (rest.startsWith(":") && rest.length > 1) {
      return `${host}${rest}`;
    }
    return host;
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx > 0 && trimmed.indexOf(":") === colonIdx) {
    return `${trimmed.slice(0, colonIdx)}:${trimmed.slice(colonIdx + 1)}`;
  }
  return trimmed;
}

/**
 * Pure helper determining whether a Gecko channel's hostPort matches one of the
 * user-configured XMNote endpoints and should bypass the system proxy.
 * Non-matching hosts (e.g., Zotero official sync, Nutstore WebDAV) ALWAYS return false.
 */
export function shouldBypassProxy(
  targetHostPort: string,
  configuredEndpoints: string[],
): boolean {
  const normalizedTarget = normalizeIncomingHostPort(targetHostPort);
  if (!normalizedTarget) {
    return false;
  }
  for (const endpoint of configuredEndpoints) {
    const candidate = extractHostPort(endpoint);
    if (!candidate) {
      continue;
    }
    if (normalizedTarget === candidate) {
      return true;
    }
    // Gecko nsIURI.hostPort omits port when it equals the scheme default (80/443).
    const defaultHttpHost: string | null = candidate.endsWith(":80")
      ? candidate.slice(0, -3)
      : null;
    const defaultHttpsHost: string | null = candidate.endsWith(":443")
      ? candidate.slice(0, -4)
      : null;
    if (
      (defaultHttpHost && normalizedTarget === defaultHttpHost) ||
      (defaultHttpsHost && normalizedTarget === defaultHttpsHost)
    ) {
      return true;
    }
  }
  return false;
}

export interface ProxyFilterStatus {
  enabled: boolean;
  registered: boolean;
  endpoints: string[];
  diagnosticMessage?: string;
}

export interface GeckoProtocolProxyService {
  registerFilter(filter: GeckoProxyFilter, position: number): void;
  unregisterFilter(filter: GeckoProxyFilter): void;
  newProxyInfo(
    type: string,
    host: string,
    port: number,
    proxyAuthorizationHeader: string,
    connectionIsolationKey: string,
    flags: number,
    failoverTimeout: number,
    failoverProxy: unknown,
  ): unknown;
}

export interface GeckoProxyFilterTarget {
  URI?: { hostPort?: string; scheme?: string };
  hostPort?: string;
  scheme?: string;
}

export interface GeckoProxyFilter {
  applyFilter(
    service: GeckoProtocolProxyService,
    target: GeckoProxyFilterTarget,
    proxyInfo: unknown,
    callback?: { onProxyFilterResult(result: unknown): void },
  ): unknown;
}

function getDefaultProtocolProxyService(): GeckoProtocolProxyService | null {
  try {
    if (
      typeof Cc === "undefined" ||
      typeof Ci === "undefined" ||
      !Cc["@mozilla.org/network/protocol-proxy-service;1"]
    ) {
      return null;
    }
    return Cc["@mozilla.org/network/protocol-proxy-service;1"].getService(
      Ci.nsIProtocolProxyService,
    ) as unknown as GeckoProtocolProxyService;
  } catch {
    return null;
  }
}

export class GeckoProxyFilterManager {
  private readonly logger: RedactedLogger;
  private readonly ppsProvider: () => GeckoProtocolProxyService | null;
  private activeFilter: GeckoProxyFilter | null = null;
  private activeService: GeckoProtocolProxyService | null = null;
  private status: ProxyFilterStatus = {
    enabled: false,
    registered: false,
    endpoints: [],
  };

  constructor(options: {
    logger: RedactedLogger;
    proxyService?: GeckoProtocolProxyService | null;
  }) {
    this.logger = options.logger;
    this.ppsProvider =
      options.proxyService !== undefined
        ? () => options.proxyService ?? null
        : getDefaultProtocolProxyService;
  }

  public getStatus(): ProxyFilterStatus {
    return {
      ...this.status,
      endpoints: [...this.status.endpoints],
    };
  }

  public configure(enabled: boolean, endpoints: string[]): ProxyFilterStatus {
    this.unregister();
    const validEndpoints = endpoints
      .map((e) => e.trim())
      .filter((e) => extractHostPort(e) !== null);

    if (!enabled || validEndpoints.length === 0) {
      this.status = {
        enabled,
        registered: false,
        endpoints: validEndpoints,
      };
      return this.getStatus();
    }

    const pps = this.ppsProvider();
    if (!pps) {
      const guidance = this.buildFallbackGuidance(validEndpoints);
      const diagnosticMessage = `XPCOM nsIProtocolProxyService unavailable. ${guidance}`;
      this.status = {
        enabled,
        registered: false,
        endpoints: validEndpoints,
        diagnosticMessage,
      };
      this.logger.warn(diagnosticMessage);
      return this.getStatus();
    }

    const filter: GeckoProxyFilter = {
      applyFilter: (service, target, proxyInfo, callback) => {
        const hostPort = target?.URI?.hostPort ?? target?.hostPort ?? "";
        const match =
          hostPort.length > 0 && shouldBypassProxy(hostPort, validEndpoints);
        const result = match
          ? service.newProxyInfo("direct", "", 0, "", "", 0, 0, null)
          : proxyInfo;
        if (callback && typeof callback.onProxyFilterResult === "function") {
          callback.onProxyFilterResult(result);
          return undefined;
        }
        return result;
      },
    };

    try {
      pps.registerFilter(filter, 0);
      this.activeFilter = filter;
      this.activeService = pps;
      this.status = {
        enabled,
        registered: true,
        endpoints: validEndpoints,
      };
      this.logger.info("Registered Gecko proxy bypass filter", {
        hosts: validEndpoints.map((e) => extractHostPort(e)),
      });
    } catch (error) {
      const guidance = this.buildFallbackGuidance(validEndpoints);
      const diagnosticMessage = `Failed to register Gecko proxy filter. ${guidance}`;
      this.status = {
        enabled,
        registered: false,
        endpoints: validEndpoints,
        diagnosticMessage,
      };
      this.logger.warn(diagnosticMessage, error);
    }

    return this.getStatus();
  }

  public unregister(): void {
    if (this.activeFilter && this.activeService) {
      try {
        this.activeService.unregisterFilter(this.activeFilter);
        this.logger.info("Unregistered Gecko proxy bypass filter");
      } catch (error) {
        this.logger.warn("Failed to unregister Gecko proxy filter", error);
      }
    }
    this.activeFilter = null;
    this.activeService = null;
    this.status = {
      ...this.status,
      registered: false,
    };
  }

  private buildFallbackGuidance(endpoints: string[]): string {
    const hosts = endpoints
      .map((e) => {
        try {
          return new URL(e).hostname;
        } catch {
          return "";
        }
      })
      .filter((h) => h.length > 0);
    const list = Array.from(new Set(hosts)).join(", ");
    return `Add ${list || "your XMNote endpoint hosts"} to Zotero Config Editor preference network.proxy.no_proxies_on as a fallback.`;
  }
}
