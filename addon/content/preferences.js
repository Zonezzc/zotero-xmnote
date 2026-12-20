(function () {
  const ROOT_ID = "zotero-xmnote-prefs-root";
  let observer = null;

  function tryMount() {
    const root = document.getElementById(ROOT_ID);
    if (!root) {
      return false;
    }
    const zotero =
      typeof window.Zotero !== "undefined"
        ? window.Zotero
        : typeof Zotero !== "undefined"
          ? Zotero
          : null;
    const addon = zotero && zotero.__addonInstance__;
    if (
      addon &&
      addon.hooks &&
      typeof addon.hooks.onPrefsEvent === "function"
    ) {
      addon.hooks.onPrefsEvent("load", { window, root });
      return true;
    }
    return false;
  }

  if (!tryMount() && document.documentElement) {
    observer = new MutationObserver(() => {
      if (tryMount() && observer) {
        observer.disconnect();
        observer = null;
      }
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
    window.addEventListener(
      "unload",
      () => {
        if (observer) {
          observer.disconnect();
          observer = null;
        }
      },
      { once: true },
    );
  }
})();
