import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractHostPort,
  extractSchemeHostPort,
  type GeckoProtocolProxyService,
  type GeckoProxyFilter,
  GeckoProxyFilterManager,
  type GeckoUriLike,
  shouldBypassProxy,
} from "../../src/infra/gecko-proxy-filter";
import { RedactedLogger } from "../../src/infra/redacted-logger";

function makeUri(scheme: string, hostPort: string): GeckoUriLike {
  return {
    scheme,
    hostPort,
    schemeIs: (candidate: string) => candidate.toLowerCase() === scheme,
  };
}

describe("Gecko proxy bypass filter", () => {
  const endpoints = [
    "http://100.64.0.20:8090",
    "http://192.168.4.20:8090",
    "https://xmnote.internal",
    "http://[::1]:8090",
  ];

  it("normalizes scheme and host:port accurately for IPv4, IPv6, and default ports", () => {
    assert.deepEqual(extractSchemeHostPort("http://100.64.0.20:8090/api"), {
      scheme: "http",
      hostPort: "100.64.0.20:8090",
    });
    assert.deepEqual(extractSchemeHostPort("https://xmnote.internal"), {
      scheme: "https",
      hostPort: "xmnote.internal:443",
    });
    assert.equal(extractHostPort("http://[::1]:8090"), "[::1]:8090");
    assert.equal(extractSchemeHostPort("ftp://xmnote.internal"), null);
    assert.equal(extractHostPort("not a url"), null);
  });

  it("bypasses proxy ONLY for exact configured (scheme, host, port) matches", () => {
    assert.equal(
      shouldBypassProxy("100.64.0.20:8090", endpoints, "http"),
      true,
    );
    assert.equal(
      shouldBypassProxy("192.168.4.20:8090", endpoints, "http"),
      true,
    );
    assert.equal(
      shouldBypassProxy("xmnote.internal", endpoints, "https"),
      true,
    );
    assert.equal(
      shouldBypassProxy("xmnote.internal:443", endpoints, "https"),
      true,
    );
    assert.equal(shouldBypassProxy("[::1]:8090", endpoints, "http"), true);

    // P2-2: scheme mismatch must NOT bypass proxy
    assert.equal(
      shouldBypassProxy("xmnote.internal", endpoints, "http"),
      false,
    );
    assert.equal(
      shouldBypassProxy("xmnote.internal:80", endpoints, "http"),
      false,
    );
    assert.equal(
      shouldBypassProxy("xmnote.internal:443", endpoints, "http"),
      false,
    );
    assert.equal(
      shouldBypassProxy("100.64.0.20:8090", endpoints, "https"),
      false,
    );

    // Non-matching hosts and ports must stay untouched
    assert.equal(
      shouldBypassProxy("100.64.0.20:8080", endpoints, "http"),
      false,
    );
    assert.equal(
      shouldBypassProxy("100.64.0.200:8090", endpoints, "http"),
      false,
    );
    assert.equal(
      shouldBypassProxy("api.zotero.org:443", endpoints, "https"),
      false,
    );
    assert.equal(
      shouldBypassProxy("dav.jianguoyun.com:443", endpoints, "https"),
      false,
    );
    assert.equal(
      shouldBypassProxy("xmnote.internal", endpoints, "file"),
      false,
    );
  });

  it("uses Firefox 140/153 ESR 3-arg applyFilter contract, handles non-host URIs, and guarantees callback invocation", () => {
    let registered: GeckoProxyFilter | null = null;
    let unregistered = false;
    let shouldThrowInNewProxyInfo = false;
    const directSentinel = { type: "direct" };
    const originalProxy = { type: "http", host: "127.0.0.1", port: 7890 };

    const pps: GeckoProtocolProxyService = {
      registerFilter(filter) {
        registered = filter;
      },
      unregisterFilter(filter) {
        assert.equal(filter, registered);
        unregistered = true;
      },
      newProxyInfo(
        type,
        host,
        port,
        auth,
        isolation,
        flags,
        failoverTimeout,
        failoverProxy,
      ) {
        if (shouldThrowInNewProxyInfo) {
          throw new Error("newProxyInfo boom");
        }
        assert.equal(type, "direct");
        assert.equal(host, "");
        assert.equal(port, 0);
        assert.equal(auth, "");
        assert.equal(isolation, "");
        assert.equal(flags, 0);
        assert.equal(failoverTimeout, 0);
        assert.equal(failoverProxy, null);
        return directSentinel;
      },
    };

    const logger = new RedactedLogger({ sink: { write: () => undefined } });
    const manager = new GeckoProxyFilterManager({ logger, proxyService: pps });
    const status = manager.configure(true, endpoints);
    assert.equal(status.registered, true);
    assert.ok(registered);

    const filter = registered as GeckoProxyFilter;
    assert.equal(filter.applyFilter.length, 3);

    const runFilter = (uri: GeckoUriLike) => {
      const results: unknown[] = [];
      filter.applyFilter(uri, originalProxy, {
        onProxyFilterResult(res) {
          results.push(res);
        },
      });
      assert.equal(results.length, 1);
      return results[0];
    };

    // Matching HTTP and HTTPS URIs bypass proxy
    assert.equal(
      runFilter(makeUri("http", "100.64.0.20:8090")),
      directSentinel,
    );
    assert.equal(
      runFilter(makeUri("https", "xmnote.internal")),
      directSentinel,
    );

    // Scheme mismatch and non-matching hosts preserve original proxy
    assert.equal(runFilter(makeUri("http", "xmnote.internal")), originalProxy);
    assert.equal(
      runFilter(makeUri("https", "dav.jianguoyun.com:443")),
      originalProxy,
    );
    assert.equal(
      runFilter(makeUri("https", "api.zotero.org:443")),
      originalProxy,
    );

    // Non-host URIs (about:, data:, file:) whose hostPort throws NS_ERROR_FAILURE
    for (const scheme of ["about", "data", "file"]) {
      const throwingUri: GeckoUriLike = {
        scheme,
        schemeIs: (candidate) => candidate === scheme,
        get hostPort(): string {
          throw new Error("NS_ERROR_FAILURE");
        },
      };
      assert.equal(runFilter(throwingUri), originalProxy);
    }

    // Even if hostPort throws on an http URI, callback still fires with default proxy
    const throwingHttpUri: GeckoUriLike = {
      scheme: "http",
      schemeIs: (candidate) => candidate === "http",
      get hostPort(): string {
        throw new Error("NS_ERROR_FAILURE");
      },
    };
    assert.equal(runFilter(throwingHttpUri), originalProxy);

    // Exception inside pps.newProxyInfo still invokes callback with default proxy
    shouldThrowInNewProxyInfo = true;
    assert.equal(runFilter(makeUri("http", "100.64.0.20:8090")), originalProxy);

    manager.unregister();
    assert.equal(unregistered, true);
  });

  it("surfaces network.proxy.no_proxies_on fallback guidance on XPCOM registration error", () => {
    const failingPps: GeckoProtocolProxyService = {
      registerFilter() {
        throw new Error("XPCOM denied");
      },
      unregisterFilter() {
        return undefined;
      },
      newProxyInfo() {
        return {};
      },
    };
    const logger = new RedactedLogger({ sink: { write: () => undefined } });
    const manager = new GeckoProxyFilterManager({
      logger,
      proxyService: failingPps,
    });
    const status = manager.configure(true, ["http://100.64.0.20:8090"]);
    assert.equal(status.registered, false);
    assert.ok(
      status.diagnosticMessage?.includes("network.proxy.no_proxies_on"),
    );
    assert.ok(status.diagnosticMessage?.includes("100.64.0.20"));
  });
});
