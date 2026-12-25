import type { RedactedLogger } from "./redacted-logger";

export interface SchemeHostPort {
  scheme: "http" | "https";
  hostPort: string;
}

/**
 * Extracts normalized scheme and lowercase "host:port" (with explicit default
 * port 80 for http and 443 for https). Supports IPv4, IPv6, and hostnames.
 */
export function extractSchemeHostPort(urlStr: string): SchemeHostPort | null {
  const trimmed = urlStr.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    const rawScheme = parsed.protocol.toLowerCase();
    if (rawScheme !== "http:" && rawScheme !== "https:") {
      return null;
    }
    const scheme: "http" | "https" = rawScheme === "https:" ? "https" : "http";
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname) {
      return null;
    }
    const port = parsed.port || (scheme === "https" ? "443" : "80");
    const hostPart =
      hostname.includes(":") && !hostname.startsWith("[")
        ? `[${hostname}]`
        : hostname;
    return {
      scheme,
      hostPort: `${hostPart}:${port}`,
    };
  } catch {
    return null;
  }
}

/**
 * Extracts normalized lowercase "host:port" (with explicit default port for http/https)
 * from a configured base URL. Supports IPv4, IPv6, and hostnames.
 */
export function extractHostPort(urlStr: string): string | null {
  return extractSchemeHostPort(urlStr)?.hostPort ?? null;
}

function normalizeIncomingHostPort(
  rawHostPort: string,
  targetScheme?: "http" | "https",
): string | null {
  const trimmed = rawHostPort.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  const defaultPort =
    targetScheme === "https" ? "443" : targetScheme === "http" ? "80" : null;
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
    return defaultPort ? `${host}:${defaultPort}` : host;
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx > 0 && trimmed.indexOf(":") === colonIdx) {
    return `${trimmed.slice(0, colonIdx)}:${trimmed.slice(colonIdx + 1)}`;
  }
  return defaultPort ? `${trimmed}:${defaultPort}` : trimmed;
}

/**
 * Pure helper determining whether a Gecko URI's (scheme, hostPort) matches one of
 * the user-configured XMNote endpoints and should bypass the system proxy.
 * When `targetScheme` is provided, matching is strictly scheme-aware so
 * `http://host` (port 80) never matches `https://host` (port 443).
 * Non-matching hosts (e.g., Zotero official sync, Nutstore WebDAV) ALWAYS return false.
 */
export function shouldBypassProxy(
  targetHostPort: string,
  configuredEndpoints: string[],
  targetScheme?: string,
): boolean {
  const rawScheme = targetScheme?.trim().toLowerCase();
  if (rawScheme && rawScheme !== "http" && rawScheme !== "https") {
    return false;
  }
  const normalizedScheme =
    rawScheme === "http" || rawScheme === "https" ? rawScheme : undefined;
  const normalizedTarget = normalizeIncomingHostPort(
    targetHostPort,
    normalizedScheme,
  );
  if (!normalizedTarget) {
    return false;
  }

  for (const endpoint of configuredEndpoints) {
    const candidate = extractSchemeHostPort(endpoint);
    if (!candidate) {
      continue;
    }
    if (normalizedScheme && candidate.scheme !== normalizedScheme) {
      continue;
    }
    if (normalizedTarget === candidate.hostPort) {
      return true;
    }
    // Back-compat when caller omits targetScheme: allow Gecko hostPort without default port
    if (!normalizedScheme) {
      const defaultPortSuffix = candidate.scheme === "https" ? ":443" : ":80";
      if (candidate.hostPort.endsWith(defaultPortSuffix)) {
        const bareHost = candidate.hostPort.slice(0, -defaultPortSuffix.length);
        if (normalizedTarget === bareHost) {
          return true;
        }
      }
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

export interface GeckoUriLike {
  scheme?: string;
  hostPort?: string;
  schemeIs?(scheme: string): boolean;
}

export interface GeckoProxyFilterCallback {
  onProxyFilterResult(proxyInfo: unknown): void;
}

/**
 * Firefox 60+/140/153 ESR `nsIProtocolProxyFilter` 3-argument contract:
 * `applyFilter(aURI, aProxy, aCallback): void`.
 */
export interface GeckoProxyFilter {
  applyFilter(
    uri: GeckoUriLike,
    defaultProxyInfo: unknown,
    callback: GeckoProxyFilterCallback,
  ): void;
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
      .filter((e) => extractSchemeHostPort(e) !== null);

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
      applyFilter(uri, defaultProxyInfo, callback) {
        let result = defaultProxyInfo;
        try {
          const isHttp =
            typeof uri?.schemeIs === "function"
              ? uri.schemeIs("http")
              : uri?.scheme?.toLowerCase() === "http";
          const isHttps =
            typeof uri?.schemeIs === "function"
              ? uri.schemeIs("https")
              : uri?.scheme?.toLowerCase() === "https";
          if (isHttp || isHttps) {
            const scheme: "http" | "https" = isHttps ? "https" : "http";
            const hostPort = uri?.hostPort ?? "";
            if (
              hostPort.length > 0 &&
              shouldBypassProxy(hostPort, validEndpoints, scheme)
            ) {
              result = pps.newProxyInfo("direct", "", 0, "", "", 0, 0, null);
            }
          }
        } catch {
          result = defaultProxyInfo;
        } finally {
          callback.onProxyFilterResult(result);
        }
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
        hosts: validEndpoints.map((e) => extractSchemeHostPort(e)),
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
