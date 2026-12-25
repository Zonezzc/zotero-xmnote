import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { RedactedLogger } from "../../src/infra/redacted-logger";
import { RetryQueueStore } from "../../src/infra/retry-queue-store";
import {
  extractSingleCollectionFromContext,
  extractSingleCollectionFromPane,
} from "../../src/ui/menu";
import { withTemporaryProxyBypass } from "../../src/ui/preferences-pane";
import {
  type PrefsBackend,
  PrefsStore,
  swapEndpoints,
  validatePrefs,
} from "../../src/zotero/prefs-store";
import {
  type WindowLike,
  WindowRegistry,
} from "../../src/zotero/window-registry";

describe("RedactedLogger", () => {
  it("redacts configured accessCode, auth headers, JSON fields, query params, and Error stacks", () => {
    const lines: string[] = [];
    const secret = "s3cr3tcode99";
    const logger = new RedactedLogger({
      sink: { write: (_level, line) => lines.push(line) },
      secretProvider: () => [secret],
    });

    const circular: Record<string, unknown> = { accessCode: secret };
    circular.self = circular;
    const err = new Error(`Rejected X-XMNote-Access-Code: ${secret}`);
    err.stack = `Error: ${secret}\n    at test?access_code=${secret}`;

    logger.error("Auth failed", {
      headers: {
        "X-XMNote-Access-Code": secret,
        Authorization: "Bearer tok123",
      },
      query: `http://host/api?accessCode=${secret}`,
      circular,
      err,
    });

    assert.equal(lines.length, 1);
    const joined = lines.join("\n");
    assert.ok(!joined.includes(secret), `Secret leaked: ${joined}`);
    assert.ok(!joined.includes("tok123"), `Bearer token leaked: ${joined}`);
    assert.ok(joined.includes("***"));
    assert.ok(joined.includes("[Circular]"));
  });
});

describe("RetryQueueStore", () => {
  it("persists only itemKey, queuedAt, reasonCode, and attempts without secrets", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "xmnote-queue-"));
    try {
      const queuePath = path.join(tmpDir, "zotero-xmnote", "retry-queue.json");
      const store = new RetryQueueStore({
        logger: new RedactedLogger({ sink: { write: () => undefined } }),
        io: {
          getQueuePath: () => queuePath,
          exists: async (p) =>
            fs
              .access(p)
              .then(() => true)
              .catch(() => false),
          readUTF8: (p) => fs.readFile(p, "utf8"),
          writeUTF8: (p, content) => fs.writeFile(p, content, "utf8"),
          makeDirectory: async (d) => {
            await fs.mkdir(d, { recursive: true });
          },
        },
      });

      await store.enqueue(
        ["ITEM0001", "ITEM0002"],
        "dual-endpoint-offline",
        1000,
      );
      await store.enqueue(["ITEM0001"], "dual-endpoint-offline", 2000);

      const loaded = await store.load();
      assert.equal(loaded.length, 2);
      const item1 = loaded.find((e) => e.itemKey === "ITEM0001");
      assert.equal(item1?.attempts, 2);
      assert.equal(item1?.queuedAt, 2000);

      const raw = await fs.readFile(queuePath, "utf8");
      const parsed = JSON.parse(raw);
      assert.equal(parsed.version, 2);
      assert.deepEqual(Object.keys(parsed.entries[0]).sort(), [
        "attempts",
        "itemKey",
        "queuedAt",
        "reasonCode",
      ]);

      await store.remove(["ITEM0001"]);
      const afterRemove = await store.load();
      assert.deepEqual(
        afterRemove.map((e) => e.itemKey),
        ["ITEM0002"],
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("WindowRegistry multi-window isolation", () => {
  it("cleans up ONLY the unloaded window and resolves ZoteroPane from the event target", () => {
    const insertedFtl: string[] = [];
    const cleaned: string[] = [];

    const pane1 = { getSelectedItems: () => [{ id: 1 }] };
    const pane2 = { getSelectedItems: () => [{ id: 2 }] };

    const win1: WindowLike = {
      MozXULElement: {
        insertFTLIfNeeded: (f) => insertedFtl.push(`w1:${f}`),
      },
      ZoteroPane: pane1,
    };
    const win2: WindowLike = {
      MozXULElement: {
        insertFTLIfNeeded: (f) => insertedFtl.push(`w2:${f}`),
      },
      ZoteroPane: pane2,
    };

    const registry = new WindowRegistry("zonezzc-xmnote.ftl");
    registry.registerWindow(win1);
    registry.registerWindow(win2);
    registry.addCleanup(win1, () => cleaned.push("win1"));
    registry.addCleanup(win2, () => cleaned.push("win2"));

    assert.equal(registry.getRegisteredCount(), 2);
    assert.deepEqual(insertedFtl, [
      "w1:zonezzc-xmnote.ftl",
      "w2:zonezzc-xmnote.ftl",
    ]);

    const resolvedFromWin2 = registry.resolveZoteroPaneFromEvent({
      target: { ownerDocument: { defaultView: win2 } },
    });
    assert.equal(resolvedFromWin2, pane2);

    // Unload win1: win2 MUST remain registered and untouched
    registry.unregisterWindow(win1);
    assert.deepEqual(cleaned, ["win1"]);
    assert.equal(registry.getRegisteredCount(), 1);
    assert.ok(registry.getController(win2));
    assert.equal(registry.getController(win1), undefined);
  });
});

describe("PrefsStore v2 isolation and legacy detection", () => {
  it("uses v2 namespace, validates accessCode regex, swaps endpoints, and detects legacy without reading values", () => {
    const map = new Map<string, string | number | boolean>();
    let legacyReadAttempted = false;
    const backend: PrefsBackend = {
      get: (k) => {
        if (k.startsWith("extensions.zotero.zonezzc.")) {
          legacyReadAttempted = true;
        }
        return map.get(k);
      },
      set: (k, v) => {
        map.set(k, v);
      },
      clear: (k) => {
        map.delete(k);
      },
      hasLegacyUserBranch: (prefix) => prefix === "extensions.zotero.zonezzc.",
      registerObserver: () => Symbol("obs"),
      unregisterObserver: () => undefined,
    };

    const store = new PrefsStore(backend);
    assert.equal(store.detectLegacyV1Prefs(), true);
    assert.equal(legacyReadAttempted, false);

    const prefs = store.read();
    prefs.primaryBaseUrl = "http://primary:8090";
    prefs.fallbackBaseUrl = "http://fallback:8090";
    prefs.accessCode = "INVALID!";
    assert.equal(validatePrefs(prefs).valid, false);

    prefs.accessCode = "validcode123";
    assert.equal(validatePrefs(prefs).valid, true);

    const swapped = swapEndpoints(prefs);
    assert.equal(swapped.primaryBaseUrl, "http://fallback:8090");
    assert.equal(swapped.fallbackBaseUrl, "http://primary:8090");

    store.write(swapped);
    assert.equal(
      map.get("extensions.zotero.xmnote.v2.primaryBaseUrl"),
      "http://fallback:8090",
    );
  });

  it("P1-2: observes branch changes across v2 pref keys and cleans up on disposeObservers", () => {
    const map = new Map<string, string | number | boolean>();
    const observers = new Map<symbol, () => void>();
    const backend: PrefsBackend = {
      get: (k) => map.get(k),
      set: (k, v) => {
        map.set(k, v);
        for (const fn of observers.values()) {
          fn();
        }
      },
      clear: (k) => {
        map.delete(k);
        for (const fn of observers.values()) {
          fn();
        }
      },
      hasLegacyUserBranch: () => false,
      registerObserver: (prefix, handler) => {
        assert.equal(prefix, "extensions.zotero.xmnote.v2.");
        const id = Symbol(prefix);
        observers.set(id, handler);
        return id;
      },
      unregisterObserver: (id) => {
        observers.delete(id);
      },
    };

    const store = new PrefsStore(backend);
    let changes = 0;
    store.observeChanges(() => {
      changes += 1;
    });

    const prefs = store.read();
    prefs.primaryBaseUrl = "http://changed:8090";
    store.write(prefs);
    assert.ok(changes > 0);

    const beforeDispose = changes;
    store.disposeObservers();
    assert.equal(observers.size, 0);
    store.markMigrationNoticeShown();
    assert.equal(changes, beforeDispose);
  });
});

describe("P0-6 collectionTreeRows helper & P1-5 temporary proxy bypass", () => {
  it("resolves single collection safely and returns undefined on multi-select without throwing", () => {
    const colA = { id: 1, name: "A" };
    const colB = { id: 2, name: "B" };

    assert.equal(
      extractSingleCollectionFromContext({
        collectionTreeRows: [{ isCollection: () => true, ref: colA }],
      }),
      colA,
    );
    assert.equal(
      extractSingleCollectionFromContext({
        collectionTreeRows: [
          { isCollection: () => true, ref: colA },
          { isCollection: () => true, ref: colB },
        ],
      }),
      undefined,
    );
    assert.equal(
      extractSingleCollectionFromContext({
        collectionTreeRows: [],
      }),
      undefined,
    );
    assert.equal(
      extractSingleCollectionFromContext({
        collectionTreeRows: [{ isCollection: () => false, ref: colA }],
      }),
      undefined,
    );
  });

  it("applies unsaved form endpoints to proxy bypass during probe and restores saved endpoints in finally", async () => {
    const calls: Array<{ enabled: boolean; endpoints: string[] }> = [];
    const saved = {
      primaryBaseUrl: "http://saved:8090",
      fallbackBaseUrl: "",
      accessCode: "validcode123",
      connectTimeoutMs: 4000,
      requestTimeoutMs: 20000,
      uploadTimeoutMs: 30000,
      bypassProxyForEndpoints: true,
      defaultGroupId: 0,
      defaultGroupName: "阅读",
      defaultSourceId: 0,
      defaultSourceName: "Zotero",
      wishlistGroupNames: [],
      wishlistSourceNames: [],
      protectedPhysicalGroupNames: [],
      collectionGroupMap: {},
      migrationNoticeShown: false,
    };
    const unsaved = {
      ...saved,
      primaryBaseUrl: "http://unsaved:8090",
    };

    const proxyFilter = {
      configure(enabled: boolean, endpoints: string[]) {
        calls.push({ enabled, endpoints });
        return { enabled, registered: true, endpoints };
      },
    };
    const prefsStore = { read: () => saved };

    await withTemporaryProxyBypass(
      unsaved,
      prefsStore,
      proxyFilter,
      async () => {
        assert.deepEqual(calls[0], {
          enabled: true,
          endpoints: ["http://saved:8090", "http://unsaved:8090"],
        });
      },
    );
    assert.deepEqual(calls[1], {
      enabled: true,
      endpoints: ["http://saved:8090"],
    });

    calls.length = 0;
    await assert.rejects(
      () =>
        withTemporaryProxyBypass(unsaved, prefsStore, proxyFilter, async () => {
          throw new Error("probe boom");
        }),
      /probe boom/,
    );
    assert.deepEqual(calls[1], {
      enabled: true,
      endpoints: ["http://saved:8090"],
    });
  });
});

describe("Zotero 11.0 runtime compatibility", () => {
  it("resolves single collection safely via getSelectedCollections() and guards null views", () => {
    const colA = { id: 1, name: "A" };
    const colB = { id: 2, name: "B" };

    let deprecatedCalled = false;
    assert.equal(
      extractSingleCollectionFromPane({
        libraryView: {},
        collectionsView: {},
        getSelectedCollections: () => [colA],
        getSelectedCollection: () => {
          deprecatedCalled = true;
          throw new Error("deprecated getSelectedCollection() must not run");
        },
      }),
      colA,
    );
    assert.equal(deprecatedCalled, false);

    assert.equal(
      extractSingleCollectionFromPane({
        libraryView: {},
        collectionsView: {},
        getSelectedCollections: () => [],
      }),
      undefined,
    );
    assert.equal(
      extractSingleCollectionFromPane({
        libraryView: {},
        collectionsView: {},
        getSelectedCollections: () => [colA, colB],
      }),
      undefined,
    );

    // Zotero 11 reader-only window: libraryView / collectionsView are null
    let calledOnNullView = false;
    assert.equal(
      extractSingleCollectionFromPane({
        libraryView: null,
        collectionsView: {},
        getSelectedCollections: () => {
          calledOnNullView = true;
          return [colA];
        },
      }),
      undefined,
    );
    assert.equal(
      extractSingleCollectionFromPane({
        libraryView: {},
        collectionsView: null,
        getSelectedCollections: () => {
          calledOnNullView = true;
          return [colA];
        },
      }),
      undefined,
    );
    assert.equal(calledOnNullView, false);

    // Zotero 8/9 fallback when plural getSelectedCollections is unavailable
    assert.equal(
      extractSingleCollectionFromPane({
        getSelectedCollection: () => colB,
      }),
      colB,
    );

    // Swallows errors thrown by getSelectedCollections()
    assert.equal(
      extractSingleCollectionFromPane({
        libraryView: {},
        collectionsView: {},
        getSelectedCollections: () => {
          throw new Error("view torn down");
        },
      }),
      undefined,
    );
  });

  it("declares strict_min_version 8.0 and strict_max_version 11.* in addon/manifest.json", async () => {
    const raw = await fs.readFile(
      path.resolve(process.cwd(), "addon/manifest.json"),
      "utf8",
    );
    const manifest = JSON.parse(raw) as {
      applications?: {
        zotero?: { strict_min_version?: string; strict_max_version?: string };
      };
    };
    assert.equal(manifest.applications?.zotero?.strict_min_version, "8.0");
    assert.equal(manifest.applications?.zotero?.strict_max_version, "11.*");
  });

  it("passes allowUnsafeURL: true in addon/bootstrap.js for Gecko 153 jar:file: script loading", async () => {
    const bootstrapJs = await fs.readFile(
      path.resolve(process.cwd(), "addon/bootstrap.js"),
      "utf8",
    );
    assert.match(bootstrapJs, /loadSubScriptWithOptions\s*\(/);
    assert.match(bootstrapJs, /allowUnsafeURL\s*:\s*true/);
  });
});
