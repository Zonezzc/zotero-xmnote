import {
  ACCESS_CODE_REGEX,
  DEFAULT_PREFS,
  type XMNotePluginPrefs,
} from "../domain/models";
import { extractHostPort } from "../infra/gecko-proxy-filter";

export const PREFS_PREFIX = "extensions.zotero.xmnote.v2";
export const LEGACY_PREFS_PREFIX = "extensions.zotero.zonezzc.";

export interface PrefsBackend {
  get(key: string): unknown;
  set(key: string, value: string | number | boolean): void;
  clear(key: string): void;
  hasLegacyUserBranch(prefix: string): boolean;
  registerObserver(keyPrefix: string, handler: () => void): symbol;
  unregisterObserver(id: symbol): void;
}

export interface PrefsValidationResult {
  valid: boolean;
  errors: string[];
}

function defaultZoteroPrefsBackend(): PrefsBackend {
  const xpcomObservers = new Map<
    symbol,
    { prefix: string; observer: { observe: () => void } }
  >();
  return {
    get(key: string): unknown {
      return Zotero.Prefs.get(key, true);
    },
    set(key: string, value: string | number | boolean): void {
      Zotero.Prefs.set(key, value, true);
    },
    clear(key: string): void {
      Zotero.Prefs.clear(key, true);
    },
    hasLegacyUserBranch(prefix: string): boolean {
      try {
        const branch = Services.prefs.getBranch(prefix);
        const children = branch.getChildList("");
        return children.some((child) => branch.prefHasUserValue(child));
      } catch {
        return false;
      }
    },
    registerObserver(keyPrefix: string, handler: () => void): symbol {
      // Use XPCOM branch observer directly because Zotero.Prefs.registerObserver
      // only dispatches exact key names, not branch prefixes.
      const id = Symbol(keyPrefix);
      const observer = {
        observe: () => {
          handler();
        },
      };
      Services.prefs.addObserver(keyPrefix, observer);
      xpcomObservers.set(id, { prefix: keyPrefix, observer });
      return id;
    },
    unregisterObserver(id: symbol): void {
      const entry = xpcomObservers.get(id);
      if (!entry) {
        return;
      }
      xpcomObservers.delete(id);
      Services.prefs.removeObserver(entry.prefix, entry.observer);
    },
  };
}

function fullKey(name: keyof XMNotePluginPrefs): string {
  return `${PREFS_PREFIX}.${name}`;
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function parseStringArray(value: unknown, fallback: string[]): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return [];
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item): item is string => typeof item === "string")
          .map((s) => s.trim())
          .filter(Boolean);
      }
    } catch {
      return trimmed
        .split(/[\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return [...fallback];
}

function parseCollectionGroupMap(
  value: unknown,
  fallback: Record<string, number>,
): Record<string, number> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return sanitizeCollectionMap(value as Record<string, unknown>);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return {};
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return sanitizeCollectionMap(parsed as Record<string, unknown>);
      }
    } catch {
      return { ...fallback };
    }
  }
  return { ...fallback };
}

function sanitizeCollectionMap(
  raw: Record<string, unknown>,
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw)) {
    const trimmedKey = key.trim();
    const numVal =
      typeof val === "number"
        ? val
        : typeof val === "string"
          ? Number(val)
          : NaN;
    if (trimmedKey && Number.isInteger(numVal) && numVal > 0) {
      result[trimmedKey] = numVal;
    }
  }
  return result;
}

export function validatePrefs(prefs: XMNotePluginPrefs): PrefsValidationResult {
  const errors: string[] = [];
  const primary = prefs.primaryBaseUrl.trim();
  const fallback = prefs.fallbackBaseUrl.trim();

  if (!primary) {
    errors.push("Primary endpoint URL is required");
  } else if (!extractHostPort(primary)) {
    errors.push("Primary endpoint URL is invalid");
  }

  if (fallback && !extractHostPort(fallback)) {
    errors.push("Fallback endpoint URL is invalid");
  }

  const accessCode = prefs.accessCode.trim();
  if (accessCode && !ACCESS_CODE_REGEX.test(accessCode)) {
    errors.push("Access Code must match /^[a-z0-9]{8,32}$/");
  }

  if (prefs.connectTimeoutMs < 500 || prefs.connectTimeoutMs > 30000) {
    errors.push("Connect timeout must be between 500 and 30000 ms");
  }
  if (prefs.requestTimeoutMs < 1000 || prefs.requestTimeoutMs > 120000) {
    errors.push("Request timeout must be between 1000 and 120000 ms");
  }
  if (prefs.uploadTimeoutMs < 1000 || prefs.uploadTimeoutMs > 180000) {
    errors.push("Upload timeout must be between 1000 and 180000 ms");
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export function swapEndpoints(prefs: XMNotePluginPrefs): XMNotePluginPrefs {
  return {
    ...prefs,
    primaryBaseUrl: prefs.fallbackBaseUrl,
    fallbackBaseUrl: prefs.primaryBaseUrl,
  };
}

/**
 * Isolated `extensions.zotero.xmnote.v2.*` preference store.
 * Detects legacy v1 prefs purely as a boolean without reading, copying, or logging values.
 */
export class PrefsStore {
  private readonly backend: PrefsBackend;
  private observerIds: symbol[] = [];

  constructor(backend?: PrefsBackend) {
    this.backend = backend ?? defaultZoteroPrefsBackend();
  }

  public read(): XMNotePluginPrefs {
    return {
      primaryBaseUrl: asString(
        this.backend.get(fullKey("primaryBaseUrl")),
        DEFAULT_PREFS.primaryBaseUrl,
      ).trim(),
      fallbackBaseUrl: asString(
        this.backend.get(fullKey("fallbackBaseUrl")),
        DEFAULT_PREFS.fallbackBaseUrl,
      ).trim(),
      accessCode: asString(
        this.backend.get(fullKey("accessCode")),
        DEFAULT_PREFS.accessCode,
      ).trim(),
      connectTimeoutMs: asNumber(
        this.backend.get(fullKey("connectTimeoutMs")),
        DEFAULT_PREFS.connectTimeoutMs,
      ),
      requestTimeoutMs: asNumber(
        this.backend.get(fullKey("requestTimeoutMs")),
        DEFAULT_PREFS.requestTimeoutMs,
      ),
      uploadTimeoutMs: asNumber(
        this.backend.get(fullKey("uploadTimeoutMs")),
        DEFAULT_PREFS.uploadTimeoutMs,
      ),
      bypassProxyForEndpoints: asBoolean(
        this.backend.get(fullKey("bypassProxyForEndpoints")),
        DEFAULT_PREFS.bypassProxyForEndpoints,
      ),
      defaultGroupId: asNumber(
        this.backend.get(fullKey("defaultGroupId")),
        DEFAULT_PREFS.defaultGroupId,
      ),
      defaultGroupName: asString(
        this.backend.get(fullKey("defaultGroupName")),
        DEFAULT_PREFS.defaultGroupName,
      ).trim(),
      defaultSourceId: asNumber(
        this.backend.get(fullKey("defaultSourceId")),
        DEFAULT_PREFS.defaultSourceId,
      ),
      defaultSourceName: asString(
        this.backend.get(fullKey("defaultSourceName")),
        DEFAULT_PREFS.defaultSourceName,
      ).trim(),
      wishlistGroupNames: parseStringArray(
        this.backend.get(fullKey("wishlistGroupNames")),
        DEFAULT_PREFS.wishlistGroupNames,
      ),
      wishlistSourceNames: parseStringArray(
        this.backend.get(fullKey("wishlistSourceNames")),
        DEFAULT_PREFS.wishlistSourceNames,
      ),
      protectedPhysicalGroupNames: parseStringArray(
        this.backend.get(fullKey("protectedPhysicalGroupNames")),
        DEFAULT_PREFS.protectedPhysicalGroupNames,
      ),
      collectionGroupMap: parseCollectionGroupMap(
        this.backend.get(fullKey("collectionGroupMap")),
        DEFAULT_PREFS.collectionGroupMap,
      ),
      migrationNoticeShown: asBoolean(
        this.backend.get(fullKey("migrationNoticeShown")),
        DEFAULT_PREFS.migrationNoticeShown,
      ),
    };
  }

  public write(prefs: XMNotePluginPrefs): void {
    this.backend.set(fullKey("primaryBaseUrl"), prefs.primaryBaseUrl.trim());
    this.backend.set(fullKey("fallbackBaseUrl"), prefs.fallbackBaseUrl.trim());
    this.backend.set(fullKey("accessCode"), prefs.accessCode.trim());
    this.backend.set(fullKey("connectTimeoutMs"), prefs.connectTimeoutMs);
    this.backend.set(fullKey("requestTimeoutMs"), prefs.requestTimeoutMs);
    this.backend.set(fullKey("uploadTimeoutMs"), prefs.uploadTimeoutMs);
    this.backend.set(
      fullKey("bypassProxyForEndpoints"),
      prefs.bypassProxyForEndpoints,
    );
    this.backend.set(fullKey("defaultGroupId"), prefs.defaultGroupId);
    this.backend.set(
      fullKey("defaultGroupName"),
      prefs.defaultGroupName.trim(),
    );
    this.backend.set(fullKey("defaultSourceId"), prefs.defaultSourceId);
    this.backend.set(
      fullKey("defaultSourceName"),
      prefs.defaultSourceName.trim(),
    );
    this.backend.set(
      fullKey("wishlistGroupNames"),
      JSON.stringify(prefs.wishlistGroupNames),
    );
    this.backend.set(
      fullKey("wishlistSourceNames"),
      JSON.stringify(prefs.wishlistSourceNames),
    );
    this.backend.set(
      fullKey("protectedPhysicalGroupNames"),
      JSON.stringify(prefs.protectedPhysicalGroupNames),
    );
    this.backend.set(
      fullKey("collectionGroupMap"),
      JSON.stringify(prefs.collectionGroupMap),
    );
    this.backend.set(
      fullKey("migrationNoticeShown"),
      prefs.migrationNoticeShown,
    );
  }

  public resetDefaults(): XMNotePluginPrefs {
    const migrationNoticeShown = this.read().migrationNoticeShown;
    const keys: Array<keyof XMNotePluginPrefs> = [
      "primaryBaseUrl",
      "fallbackBaseUrl",
      "accessCode",
      "connectTimeoutMs",
      "requestTimeoutMs",
      "uploadTimeoutMs",
      "bypassProxyForEndpoints",
      "defaultGroupId",
      "defaultGroupName",
      "defaultSourceId",
      "defaultSourceName",
      "wishlistGroupNames",
      "wishlistSourceNames",
      "protectedPhysicalGroupNames",
      "collectionGroupMap",
    ];
    for (const key of keys) {
      this.backend.clear(fullKey(key));
    }
    this.backend.set(fullKey("migrationNoticeShown"), migrationNoticeShown);
    return this.read();
  }

  public markMigrationNoticeShown(): void {
    this.backend.set(fullKey("migrationNoticeShown"), true);
  }

  /**
   * Returns true if any user-set legacy v1 preference key exists under `extensions.zotero.zonezzc.`.
   * NEVER reads, copies, overwrites, or logs any legacy preference values.
   */
  public detectLegacyV1Prefs(): boolean {
    return this.backend.hasLegacyUserBranch(LEGACY_PREFS_PREFIX);
  }

  public observeChanges(handler: () => void): void {
    const id = this.backend.registerObserver(`${PREFS_PREFIX}.`, handler);
    this.observerIds.push(id);
  }

  public disposeObservers(): void {
    for (const id of this.observerIds) {
      try {
        this.backend.unregisterObserver(id);
      } catch {
        // Ignore observer cleanup errors during shutdown.
      }
    }
    this.observerIds = [];
  }
}
