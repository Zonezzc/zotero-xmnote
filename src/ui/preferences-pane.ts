import { ACCESS_CODE_REGEX, type XMNotePluginPrefs } from "../domain/models";
import type { GeckoProxyFilterManager } from "../infra/gecko-proxy-filter";
import type { RedactedLogger } from "../infra/redacted-logger";
import type { XMNoteClient } from "../infra/xmnote-client";
import {
  type PrefsStore,
  swapEndpoints,
  validatePrefs,
} from "../zotero/prefs-store";

export interface PreferencesPaneDeps {
  prefsStore: PrefsStore;
  proxyFilter: GeckoProxyFilterManager;
  createClient: (prefs: XMNotePluginPrefs) => XMNoteClient;
  logger: RedactedLogger;
  onPrefsSaved: (prefs: XMNotePluginPrefs) => void;
}

const boundRoots = new WeakSet<Element>();

function getEl<T extends HTMLElement>(root: ParentNode, id: string): T | null {
  return root.querySelector(`#${id}`) as T | null;
}

function getInputValue(root: ParentNode, id: string): string {
  const el = getEl<HTMLInputElement | HTMLTextAreaElement>(root, id);
  return el ? el.value : "";
}

function setInputValue(root: ParentNode, id: string, value: string): void {
  const el = getEl<HTMLInputElement | HTMLTextAreaElement>(root, id);
  if (el) {
    el.value = value;
  }
}

function getCheckboxValue(root: ParentNode, id: string): boolean {
  const el = getEl<HTMLInputElement & { checked: boolean }>(root, id);
  return Boolean(el?.checked);
}

function setCheckboxValue(
  root: ParentNode,
  id: string,
  checked: boolean,
): void {
  const el = getEl<HTMLInputElement & { checked: boolean }>(root, id);
  if (el) {
    el.checked = checked;
  }
}

function parseListField(raw: string): string[] {
  return raw
    .split(/[\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function setStatus(
  root: ParentNode,
  id: string,
  message: string,
  tone: "info" | "success" | "error",
): void {
  const el = getEl<HTMLElement>(root, id);
  if (!el) {
    return;
  }
  el.textContent = message;
  el.style.display = message ? "block" : "none";
  if (tone === "success") {
    el.style.color = "#155724";
  } else if (tone === "error") {
    el.style.color = "#721c24";
  } else {
    el.style.color = "#333333";
  }
}

function renderProxyStatus(
  root: ParentNode,
  proxyFilter: GeckoProxyFilterManager,
): void {
  const status = proxyFilter.getStatus();
  if (!status.enabled) {
    setStatus(root, "xmnote-proxy-status", "Proxy bypass disabled.", "info");
    return;
  }
  if (status.registered) {
    setStatus(
      root,
      "xmnote-proxy-status",
      `Direct proxy bypass active for ${status.endpoints.length} endpoint(s).`,
      "success",
    );
    return;
  }
  setStatus(
    root,
    "xmnote-proxy-status",
    status.diagnosticMessage ??
      "Proxy filter inactive. Add XMNote endpoint hosts to network.proxy.no_proxies_on as a fallback.",
    "error",
  );
}

function populateForm(
  root: ParentNode,
  prefs: XMNotePluginPrefs,
  proxyFilter: GeckoProxyFilterManager,
): void {
  setInputValue(root, "xmnote-primary-base-url", prefs.primaryBaseUrl);
  setInputValue(root, "xmnote-fallback-base-url", prefs.fallbackBaseUrl);
  setInputValue(root, "xmnote-access-code", prefs.accessCode);
  setInputValue(
    root,
    "xmnote-connect-timeout-ms",
    String(prefs.connectTimeoutMs),
  );
  setInputValue(
    root,
    "xmnote-request-timeout-ms",
    String(prefs.requestTimeoutMs),
  );
  setInputValue(
    root,
    "xmnote-upload-timeout-ms",
    String(prefs.uploadTimeoutMs),
  );
  setCheckboxValue(root, "xmnote-bypass-proxy", prefs.bypassProxyForEndpoints);
  setInputValue(root, "xmnote-default-group-id", String(prefs.defaultGroupId));
  setInputValue(root, "xmnote-default-group-name", prefs.defaultGroupName);
  setInputValue(
    root,
    "xmnote-default-source-id",
    String(prefs.defaultSourceId),
  );
  setInputValue(root, "xmnote-default-source-name", prefs.defaultSourceName);
  setInputValue(
    root,
    "xmnote-wishlist-group-names",
    prefs.wishlistGroupNames.join(", "),
  );
  setInputValue(
    root,
    "xmnote-wishlist-source-names",
    prefs.wishlistSourceNames.join(", "),
  );
  setInputValue(
    root,
    "xmnote-protected-physical-group-names",
    prefs.protectedPhysicalGroupNames.join(", "),
  );
  setInputValue(
    root,
    "xmnote-collection-group-map",
    JSON.stringify(prefs.collectionGroupMap, null, 2),
  );
  setCheckboxValue(
    root,
    "xmnote-migration-notice-shown",
    prefs.migrationNoticeShown,
  );
  renderProxyStatus(root, proxyFilter);
}

function readForm(
  root: ParentNode,
): { prefs: XMNotePluginPrefs } | { error: string } {
  let collectionGroupMap: Record<string, number> = {};
  const rawMap = getInputValue(root, "xmnote-collection-group-map").trim();
  if (rawMap) {
    try {
      const parsed = JSON.parse(rawMap);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          error:
            "Collection-to-group map must be a JSON object mapping collection names to numeric group IDs.",
        };
      }
      collectionGroupMap = {};
      for (const [k, v] of Object.entries(parsed)) {
        const groupId = Number(v);
        if (!Number.isInteger(groupId) || groupId <= 0) {
          return {
            error: `Invalid group ID for collection "${k}": expected a positive integer.`,
          };
        }
        collectionGroupMap[k.trim()] = groupId;
      }
    } catch {
      return { error: "Collection-to-group map is not valid JSON." };
    }
  }

  const prefs: XMNotePluginPrefs = {
    primaryBaseUrl: getInputValue(root, "xmnote-primary-base-url").trim(),
    fallbackBaseUrl: getInputValue(root, "xmnote-fallback-base-url").trim(),
    accessCode: getInputValue(root, "xmnote-access-code").trim(),
    connectTimeoutMs:
      Number.parseInt(getInputValue(root, "xmnote-connect-timeout-ms"), 10) ||
      4000,
    requestTimeoutMs:
      Number.parseInt(getInputValue(root, "xmnote-request-timeout-ms"), 10) ||
      20000,
    uploadTimeoutMs:
      Number.parseInt(getInputValue(root, "xmnote-upload-timeout-ms"), 10) ||
      30000,
    bypassProxyForEndpoints: getCheckboxValue(root, "xmnote-bypass-proxy"),
    defaultGroupId:
      Number.parseInt(getInputValue(root, "xmnote-default-group-id"), 10) || 0,
    defaultGroupName: getInputValue(root, "xmnote-default-group-name").trim(),
    defaultSourceId:
      Number.parseInt(getInputValue(root, "xmnote-default-source-id"), 10) || 0,
    defaultSourceName: getInputValue(root, "xmnote-default-source-name").trim(),
    wishlistGroupNames: parseListField(
      getInputValue(root, "xmnote-wishlist-group-names"),
    ),
    wishlistSourceNames: parseListField(
      getInputValue(root, "xmnote-wishlist-source-names"),
    ),
    protectedPhysicalGroupNames: parseListField(
      getInputValue(root, "xmnote-protected-physical-group-names"),
    ),
    collectionGroupMap,
    migrationNoticeShown: getCheckboxValue(
      root,
      "xmnote-migration-notice-shown",
    ),
  };

  return { prefs };
}

function populateSelectOptions(
  doc: Document,
  selectEl: HTMLSelectElement | null,
  items: Array<{ id: number; name: string }>,
  selectedId: number,
): void {
  if (!selectEl) {
    return;
  }
  while (selectEl.firstChild) {
    selectEl.removeChild(selectEl.firstChild);
  }
  const placeholder = doc.createElement("option");
  placeholder.value = "0";
  placeholder.textContent = "--";
  selectEl.appendChild(placeholder);

  for (const item of items) {
    const opt = doc.createElement("option");
    opt.value = String(item.id);
    opt.textContent = `${item.name} (#${item.id})`;
    if (item.id === selectedId) {
      opt.selected = true;
    }
    selectEl.appendChild(opt);
  }
}

export async function withTemporaryProxyBypass<T>(
  formPrefs: XMNotePluginPrefs,
  prefsStore: Pick<PrefsStore, "read">,
  proxyFilter: Pick<GeckoProxyFilterManager, "configure">,
  fn: () => Promise<T>,
): Promise<T> {
  const saved = prefsStore.read();
  const savedEndpoints = [saved.primaryBaseUrl, saved.fallbackBaseUrl].filter(
    (url) => url.trim().length > 0,
  );
  const formEndpoints = [
    formPrefs.primaryBaseUrl,
    formPrefs.fallbackBaseUrl,
  ].filter((url) => url.trim().length > 0);
  const mergedEndpoints = Array.from(
    new Set([...savedEndpoints, ...formEndpoints]),
  );

  if (formPrefs.bypassProxyForEndpoints && mergedEndpoints.length > 0) {
    proxyFilter.configure(true, mergedEndpoints);
  }
  try {
    return await fn();
  } finally {
    proxyFilter.configure(saved.bypassProxyForEndpoints, savedEndpoints);
  }
}

export function mountPreferencesPane(
  win: Window,
  root: Element,
  deps: PreferencesPaneDeps,
): void {
  if (boundRoots.has(root)) {
    return;
  }
  boundRoots.add(root);

  const doc = win.document;
  const listeners: Array<{
    el: EventTarget;
    type: string;
    fn: EventListener;
  }> = [];
  const listen = (el: EventTarget | null, type: string, fn: EventListener) => {
    if (!el) {
      return;
    }
    el.addEventListener(type, fn);
    listeners.push({ el, type, fn });
  };

  populateForm(root, deps.prefsStore.read(), deps.proxyFilter);

  const groupSelect = getEl<HTMLSelectElement>(root, "xmnote-group-picker");
  const sourceSelect = getEl<HTMLSelectElement>(root, "xmnote-source-picker");

  listen(groupSelect, "change", () => {
    const id = Number.parseInt(groupSelect?.value ?? "0", 10) || 0;
    setInputValue(root, "xmnote-default-group-id", String(id));
    const opt = groupSelect?.selectedOptions?.[0];
    if (opt && id > 0) {
      setInputValue(
        root,
        "xmnote-default-group-name",
        opt.textContent?.replace(/\s*\(#\d+\)$/, "") ?? "",
      );
    }
  });

  listen(sourceSelect, "change", () => {
    const id = Number.parseInt(sourceSelect?.value ?? "0", 10) || 0;
    setInputValue(root, "xmnote-default-source-id", String(id));
    const opt = sourceSelect?.selectedOptions?.[0];
    if (opt && id > 0) {
      setInputValue(
        root,
        "xmnote-default-source-name",
        opt.textContent?.replace(/\s*\(#\d+\)$/, "") ?? "",
      );
    }
  });

  listen(getEl(root, "xmnote-access-code"), "input", () => {
    const code = getInputValue(root, "xmnote-access-code").trim();
    if (!code) {
      setStatus(root, "xmnote-config-status", "", "info");
      return;
    }
    if (!ACCESS_CODE_REGEX.test(code)) {
      setStatus(
        root,
        "xmnote-config-status",
        "Access Code format invalid: use 8-32 lowercase letters or digits.",
        "error",
      );
    } else {
      setStatus(root, "xmnote-config-status", "", "info");
    }
  });

  listen(getEl(root, "xmnote-swap-endpoints"), "command", () => {
    const parsed = readForm(root);
    if ("error" in parsed) {
      setStatus(root, "xmnote-config-status", parsed.error, "error");
      return;
    }
    const swapped = swapEndpoints(parsed.prefs);
    setInputValue(root, "xmnote-primary-base-url", swapped.primaryBaseUrl);
    setInputValue(root, "xmnote-fallback-base-url", swapped.fallbackBaseUrl);
    setStatus(
      root,
      "xmnote-config-status",
      "Swapped primary and fallback endpoints. Click Save to apply.",
      "info",
    );
  });

  listen(getEl(root, "xmnote-test-connection"), "command", () => {
    void (async () => {
      const parsed = readForm(root);
      if ("error" in parsed) {
        setStatus(root, "xmnote-connection-status", parsed.error, "error");
        return;
      }
      const validation = validatePrefs(parsed.prefs);
      if (!validation.valid) {
        setStatus(
          root,
          "xmnote-connection-status",
          validation.errors.join("; "),
          "error",
        );
        return;
      }
      setStatus(root, "xmnote-connection-status", "Probing...", "info");
      try {
        await withTemporaryProxyBypass(
          parsed.prefs,
          deps.prefsStore,
          deps.proxyFilter,
          async () => {
            const client = deps.createClient(parsed.prefs);
            const probe = await client.getAccessAuth();
            const [groups, sources] = await Promise.all([
              client.listGroups(),
              client.listSources(),
            ]);
            populateSelectOptions(
              doc,
              groupSelect,
              groups,
              parsed.prefs.defaultGroupId,
            );
            populateSelectOptions(
              doc,
              sourceSelect,
              sources,
              parsed.prefs.defaultSourceId,
            );
            setStatus(
              root,
              "xmnote-connection-status",
              `Connected via ${probe.endpoint} (${groups.length} groups, ${sources.length} sources).`,
              "success",
            );
          },
        );
      } catch (error) {
        deps.logger.warn("Connection probe failed", error);
        setStatus(
          root,
          "xmnote-connection-status",
          deps.logger.redactString(
            error instanceof Error ? error.message : String(error),
          ),
          "error",
        );
      }
    })();
  });

  listen(getEl(root, "xmnote-refresh-metadata"), "command", () => {
    void (async () => {
      const parsed = readForm(root);
      if ("error" in parsed) {
        setStatus(root, "xmnote-config-status", parsed.error, "error");
        return;
      }
      const validation = validatePrefs(parsed.prefs);
      if (!validation.valid) {
        setStatus(
          root,
          "xmnote-config-status",
          validation.errors.join("; "),
          "error",
        );
        return;
      }
      setStatus(root, "xmnote-config-status", "Loading metadata...", "info");
      try {
        await withTemporaryProxyBypass(
          parsed.prefs,
          deps.prefsStore,
          deps.proxyFilter,
          async () => {
            const client = deps.createClient(parsed.prefs);
            await client.getAccessAuth();
            const [groups, sources] = await Promise.all([
              client.listGroups(),
              client.listSources(),
            ]);
            populateSelectOptions(
              doc,
              groupSelect,
              groups,
              parsed.prefs.defaultGroupId,
            );
            populateSelectOptions(
              doc,
              sourceSelect,
              sources,
              parsed.prefs.defaultSourceId,
            );
            setStatus(
              root,
              "xmnote-config-status",
              `Loaded ${groups.length} groups and ${sources.length} sources.`,
              "success",
            );
          },
        );
      } catch (error) {
        deps.logger.warn("Metadata refresh failed", error);
        setStatus(
          root,
          "xmnote-config-status",
          deps.logger.redactString(
            error instanceof Error ? error.message : String(error),
          ),
          "error",
        );
      }
    })();
  });

  listen(getEl(root, "xmnote-save-config"), "command", () => {
    const parsed = readForm(root);
    if ("error" in parsed) {
      setStatus(root, "xmnote-config-status", parsed.error, "error");
      return;
    }
    const validation = validatePrefs(parsed.prefs);
    if (!validation.valid) {
      setStatus(
        root,
        "xmnote-config-status",
        validation.errors.join("; "),
        "error",
      );
      return;
    }
    deps.prefsStore.write(parsed.prefs);
    deps.onPrefsSaved(parsed.prefs);
    renderProxyStatus(root, deps.proxyFilter);
    setStatus(root, "xmnote-config-status", "Configuration saved.", "success");
  });

  listen(getEl(root, "xmnote-reset-defaults"), "command", () => {
    const defaults = deps.prefsStore.resetDefaults();
    populateForm(root, defaults, deps.proxyFilter);
    deps.onPrefsSaved(defaults);
    setStatus(
      root,
      "xmnote-config-status",
      "Configuration reset to defaults.",
      "success",
    );
  });

  const onUnload = () => {
    for (const item of listeners) {
      item.el.removeEventListener(item.type, item.fn);
    }
    win.removeEventListener("unload", onUnload);
    boundRoots.delete(root);
  };
  win.addEventListener("unload", onUnload);
}
