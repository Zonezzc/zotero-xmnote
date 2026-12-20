import { config } from "../package.json";
import type { EndpointFailoverController } from "./infra/endpoint-failover";
import type { GeckoProxyFilterManager } from "./infra/gecko-proxy-filter";
import type { RedactedLogger } from "./infra/redacted-logger";
import type { RetryQueueStore } from "./infra/retry-queue-store";
import type { XMNoteClient } from "./infra/xmnote-client";
import type { XMNoteMenuManager } from "./ui/menu";
import type { PrefsStore } from "./zotero/prefs-store";
import type { WindowRegistry } from "./zotero/window-registry";
import hooks from "./hooks";

export interface AddonRuntime {
  prefsStore: PrefsStore;
  logger: RedactedLogger;
  proxyFilter: GeckoProxyFilterManager;
  failover: EndpointFailoverController;
  client: XMNoteClient;
  retryQueue: RetryQueueStore;
  windowRegistry: WindowRegistry;
  menuManager: XMNoteMenuManager;
}

class Addon {
  public data: {
    alive: boolean;
    config: typeof config;
    env: "development" | "production";
    initialized: boolean;
    prefPaneID?: string;
  };
  public hooks: typeof hooks;
  public runtime!: AddonRuntime;

  constructor() {
    this.data = {
      alive: true,
      config,
      env: __env__,
      initialized: false,
    };
    this.hooks = hooks;
  }
}

export default Addon;
