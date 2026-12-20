import type { XMNotePluginPrefs } from "./domain/models";
import { executeSyncSession } from "./application/sync-executor";
import { EndpointFailoverController } from "./infra/endpoint-failover";
import { GeckoProxyFilterManager } from "./infra/gecko-proxy-filter";
import { ZoteroHttpTransport } from "./infra/http-transport";
import { RedactedLogger } from "./infra/redacted-logger";
import { RetryQueueStore } from "./infra/retry-queue-store";
import { HttpXMNoteClient, type XMNoteClient } from "./infra/xmnote-client";
import { XMNoteMenuManager } from "./ui/menu";
import {
  formatSyncReportSummary,
  showLegacyMigrationNotice,
  showProgress,
  showToast,
} from "./ui/notifier";
import { mountPreferencesPane } from "./ui/preferences-pane";
import { confirmSyncPlan } from "./ui/sync-preview-dialog";
import {
  createZoteroImageProbes,
  downscaleImageInZotero,
} from "./zotero/annotation-cache";
import { PrefsStore, validatePrefs } from "./zotero/prefs-store";
import {
  readZoteroBooksByIds,
  readZoteroBooksByKeys,
} from "./zotero/sqlite-reader";
import { type WindowLike, WindowRegistry } from "./zotero/window-registry";

const PREF_PANE_ID_SUFFIX = "preferences";

function getPrefsFromStore(): XMNotePluginPrefs {
  return addon.runtime.prefsStore.read();
}

function configureRuntimeFromPrefs(prefs: XMNotePluginPrefs): void {
  const endpoints = [prefs.primaryBaseUrl, prefs.fallbackBaseUrl].filter(
    (url) => url.trim().length > 0,
  );
  addon.runtime.proxyFilter.configure(prefs.bypassProxyForEndpoints, endpoints);
  addon.runtime.failover.updateConfig({
    primaryBaseUrl: prefs.primaryBaseUrl,
    fallbackBaseUrl: prefs.fallbackBaseUrl,
    accessCode: prefs.accessCode,
    connectTimeoutMs: prefs.connectTimeoutMs,
    requestTimeoutMs: prefs.requestTimeoutMs,
    uploadTimeoutMs: prefs.uploadTimeoutMs,
  });
}

function createTempClient(prefs: XMNotePluginPrefs): XMNoteClient {
  const logger = addon.runtime.logger;
  const failover = new EndpointFailoverController({
    config: {
      primaryBaseUrl: prefs.primaryBaseUrl,
      fallbackBaseUrl: prefs.fallbackBaseUrl,
      accessCode: prefs.accessCode,
      connectTimeoutMs: prefs.connectTimeoutMs,
      requestTimeoutMs: prefs.requestTimeoutMs,
      uploadTimeoutMs: prefs.uploadTimeoutMs,
    },
    transport: new ZoteroHttpTransport(),
    logger,
  });
  return new HttpXMNoteClient(failover);
}

async function runSyncForBooks(
  zoteroBooks: Awaited<ReturnType<typeof readZoteroBooksByIds>>,
  mode: "batch" | "single-manual",
  win?: Window,
): Promise<void> {
  const prefs = getPrefsFromStore();
  const validation = validatePrefs(prefs);
  if (!validation.valid) {
    showToast(
      addon.data.config.addonName,
      `Configuration required: ${validation.errors.join("; ")}`,
      addon.data.config.addonRef,
      5000,
      win,
    );
    return;
  }

  if (zoteroBooks.length === 0) {
    showToast(
      addon.data.config.addonName,
      "No regular bibliographic items found to sync.",
      addon.data.config.addonRef,
      3000,
      win,
    );
    return;
  }

  configureRuntimeFromPrefs(prefs);
  const progress = showProgress(
    addon.data.config.addonName,
    `Preparing ${zoteroBooks.length} item(s)...`,
    addon.data.config.addonRef,
    win,
  );

  try {
    const report = await executeSyncSession({
      zoteroBooks,
      client: addon.runtime.client,
      prefs,
      mode,
      imageProbes: createZoteroImageProbes(),
      retryQueue: addon.runtime.retryQueue,
      logger: addon.runtime.logger,
      downscaleImage: downscaleImageInZotero,
      confirmPlan: (plan) => confirmSyncPlan(plan, win),
      onProgress: (msg) => progress.update(msg),
    });
    const summary = formatSyncReportSummary(report);
    progress.finish(summary, report.status === "offline" ? 5000 : 4000);
  } catch (error) {
    addon.runtime.logger.error("Sync session failed", error);
    const message = addon.runtime.logger.redactString(
      error instanceof Error ? error.message : String(error),
    );
    progress.finish(`Sync failed: ${message}`, 5000);
  }
}

async function handleSyncSelectedItems(
  items: Zotero.Item[],
  win?: Window,
): Promise<void> {
  const itemIds = items.map((item) => item.id);
  const books = await readZoteroBooksByIds(itemIds);
  const mode = books.length === 1 ? "single-manual" : "batch";
  await runSyncForBooks(books, mode, win);
}

async function handleSyncCollection(
  collection: Zotero.Collection,
  win?: Window,
): Promise<void> {
  const childIds = collection.getChildItems(true);
  const books = await readZoteroBooksByIds(childIds);
  await runSyncForBooks(books, "batch", win);
}

async function handleRetryOfflineQueue(win?: Window): Promise<void> {
  const entries = await addon.runtime.retryQueue.load();
  if (entries.length === 0) {
    showToast(
      addon.data.config.addonName,
      "Offline retry queue is empty.",
      addon.data.config.addonRef,
      3000,
      win,
    );
    return;
  }
  const libraryID = Zotero.Libraries.userLibraryID;
  const books = await readZoteroBooksByKeys(
    libraryID,
    entries.map((entry) => entry.itemKey),
  );
  await runSyncForBooks(books, "batch", win);
}

async function onStartup(): Promise<void> {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  const prefsStore = new PrefsStore();
  const logger = new RedactedLogger({
    secretProvider: () => {
      const code = prefsStore.read().accessCode;
      return code ? [code] : [];
    },
  });
  const proxyFilter = new GeckoProxyFilterManager({ logger });
  const initialPrefs = prefsStore.read();

  const failover = new EndpointFailoverController({
    config: {
      primaryBaseUrl: initialPrefs.primaryBaseUrl,
      fallbackBaseUrl: initialPrefs.fallbackBaseUrl,
      accessCode: initialPrefs.accessCode,
      connectTimeoutMs: initialPrefs.connectTimeoutMs,
      requestTimeoutMs: initialPrefs.requestTimeoutMs,
      uploadTimeoutMs: initialPrefs.uploadTimeoutMs,
    },
    transport: new ZoteroHttpTransport(),
    logger,
  });
  const client = new HttpXMNoteClient(failover);
  const retryQueue = new RetryQueueStore({ logger });
  const windowRegistry = new WindowRegistry(
    `${addon.data.config.addonRef}-xmnote.ftl`,
  );
  const menuManager = new XMNoteMenuManager({
    pluginID: addon.data.config.addonID,
    addonRef: addon.data.config.addonRef,
    windowRegistry,
    logger,
    handlers: {
      syncSelectedItems: handleSyncSelectedItems,
      syncCollection: handleSyncCollection,
      retryOfflineQueue: handleRetryOfflineQueue,
    },
  });

  addon.runtime = {
    prefsStore,
    logger,
    proxyFilter,
    failover,
    client,
    retryQueue,
    windowRegistry,
    menuManager,
  };

  configureRuntimeFromPrefs(initialPrefs);

  prefsStore.observeChanges(() => {
    const nextPrefs = prefsStore.read();
    configureRuntimeFromPrefs(nextPrefs);
  });

  const prefPaneId = await Zotero.PreferencePanes.register({
    pluginID: addon.data.config.addonID,
    id: `${addon.data.config.addonID}-${PREF_PANE_ID_SUFFIX}`,
    src: `${rootURI}content/preferences.xhtml`,
    scripts: [`${rootURI}content/preferences.js`],
    label: "XMnote",
    image: `chrome://${addon.data.config.addonRef}/content/icons/favicon.png`,
  });
  addon.data.prefPaneID = prefPaneId;

  menuManager.register();

  for (const win of Zotero.getMainWindows()) {
    await onMainWindowLoad(win);
  }

  // Non-destructive one-time migration notice for legacy v1 preferences
  if (!initialPrefs.migrationNoticeShown && prefsStore.detectLegacyV1Prefs()) {
    prefsStore.markMigrationNoticeShown();
    const activeWin = Zotero.getMainWindow();
    showLegacyMigrationNotice(activeWin);
  }

  addon.data.initialized = true;
  logger.info("Zotero XMnote v2 initialized");
}

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow): Promise<void> {
  addon.runtime?.windowRegistry.registerWindow(win as unknown as WindowLike);
}

async function onMainWindowUnload(win: Window): Promise<void> {
  addon.runtime?.windowRegistry.unregisterWindow(win as unknown as WindowLike);
}

async function onShutdown(): Promise<void> {
  if (addon.runtime) {
    addon.runtime.logger.info("Shutting down Zotero XMnote v2");
    addon.runtime.menuManager.unregister();
    addon.runtime.prefsStore.disposeObservers();
    addon.runtime.proxyFilter.unregister();
    addon.runtime.windowRegistry.disposeAll();
  }
  if (addon.data.prefPaneID) {
    try {
      Zotero.PreferencePanes.unregister(addon.data.prefPaneID);
    } catch {
      // Ignore unregister errors if Zotero already removed the pane.
    }
  }
  addon.data.alive = false;
  addon.data.initialized = false;
  // @ts-expect-error - Plugin instance is dynamically attached to Zotero
  delete Zotero[addon.data.config.addonInstance];
}

async function onPrefsEvent(
  type: string,
  data: { window: Window; root?: Element },
): Promise<void> {
  if (type !== "load" || !addon.runtime) {
    return;
  }
  const root =
    data.root ??
    data.window.document.getElementById("zotero-xmnote-prefs-root") ??
    undefined;
  if (!root) {
    return;
  }
  mountPreferencesPane(data.window, root, {
    prefsStore: addon.runtime.prefsStore,
    proxyFilter: addon.runtime.proxyFilter,
    createClient: createTempClient,
    logger: addon.runtime.logger,
    onPrefsSaved: (prefs) => configureRuntimeFromPrefs(prefs),
  });
}

export default {
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  onPrefsEvent,
};
