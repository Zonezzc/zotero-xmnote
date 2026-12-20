import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractHostPort,
  type GeckoProtocolProxyService,
  type GeckoProxyFilter,
  GeckoProxyFilterManager,
  shouldBypassProxy,
} from "../../src/infra/gecko-proxy-filter";
import { RedactedLogger } from "../../src/infra/redacted-logger";

describe("Gecko proxy bypass filter", () => {
  const endpoints = [
    "http://100.64.0.20:8090",
    "http://192.168.4.20:8090",
    "https://xmnote.internal",
    "http://[::1]:8090",
  ];

  it("normalizes host:port accurately for IPv4, IPv6, and default ports", () => {
    assert.equal(
      extractHostPort("http://100.64.0.20:8090/api"),
      "100.64.0.20:8090",
    );
    assert.equal(
      extractHostPort("https://xmnote.internal"),
      "xmnote.internal:443",
    );
    assert.equal(extractHostPort("http://[::1]:8090"), "[::1]:8090");
    assert.equal(extractHostPort("not a url"), null);
  });

  it("bypasses proxy ONLY for exact configured host:port matches", () => {
    assert.equal(shouldBypassProxy("100.64.0.20:8090", endpoints), true);
    assert.equal(shouldBypassProxy("192.168.4.20:8090", endpoints), true);
    assert.equal(shouldBypassProxy("xmnote.internal", endpoints), true);
    assert.equal(shouldBypassProxy("xmnote.internal:443", endpoints), true);
    assert.equal(shouldBypassProxy("[::1]:8090", endpoints), true);

    // Non-matching hosts and ports must stay untouched
    assert.equal(shouldBypassProxy("100.64.0.20:8080", endpoints), false);
    assert.equal(shouldBypassProxy("100.64.0.200:8090", endpoints), false);
    assert.equal(shouldBypassProxy("api.zotero.org:443", endpoints), false);
    assert.equal(shouldBypassProxy("dav.jianguoyun.com:443", endpoints), false);
  });

  it("registers direct filter, preserves non-matching proxy info, and unregisters cleanly", () => {
    let registered: GeckoProxyFilter | null = null;
    let unregistered = false;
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
      newProxyInfo(type) {
        assert.equal(type, "direct");
        return directSentinel;
      },
    };

    const logger = new RedactedLogger({ sink: { write: () => undefined } });
    const manager = new GeckoProxyFilterManager({ logger, proxyService: pps });
    const status = manager.configure(true, endpoints);
    assert.equal(status.registered, true);
    assert.ok(registered);

    const filter = registered as GeckoProxyFilter;
    let callbackResult: unknown = null;
    filter.applyFilter(pps, { hostPort: "100.64.0.20:8090" }, originalProxy, {
      onProxyFilterResult(res) {
        callbackResult = res;
      },
    });
    assert.equal(callbackResult, directSentinel);

    filter.applyFilter(
      pps,
      { hostPort: "dav.jianguoyun.com:443" },
      originalProxy,
      {
        onProxyFilterResult(res) {
          callbackResult = res;
        },
      },
    );
    assert.equal(callbackResult, originalProxy);

    // Channel-shaped target ({ URI: { hostPort } })
    filter.applyFilter(
      pps,
      { URI: { hostPort: "100.64.0.20:8090" } },
      originalProxy,
      {
        onProxyFilterResult(res) {
          callbackResult = res;
        },
      },
    );
    assert.equal(callbackResult, directSentinel);

    filter.applyFilter(
      pps,
      { URI: { hostPort: "api.zotero.org:443" } },
      originalProxy,
      {
        onProxyFilterResult(res) {
          callbackResult = res;
        },
      },
    );
    assert.equal(callbackResult, originalProxy);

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
