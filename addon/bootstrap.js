var chromeHandle;

function install(_data, _reason) {}

async function startup({ resourceURI, rootURI }, _reason) {
  await Zotero.initializationPromise;

  if (!rootURI) {
    rootURI = resourceURI.spec;
  }
  const normalizedRoot = rootURI.endsWith("/") ? rootURI : `${rootURI}/`;

  const aomStartup = Components.classes[
    "@mozilla.org/addons/addon-manager-startup;1"
  ].getService(Components.interfaces.amIAddonManagerStartup);
  const manifestURI = Services.io.newURI(`${normalizedRoot}manifest.json`);
  chromeHandle = aomStartup.registerChrome(manifestURI, [
    ["content", "__addonRef__", `${normalizedRoot}content/`],
  ]);

  const ctx = { rootURI: normalizedRoot };
  ctx._globalThis = ctx;

  Services.scriptloader.loadSubScript(
    `${normalizedRoot}content/scripts/__addonRef__.js`,
    ctx,
  );
  await Zotero.__addonInstance__.hooks.onStartup();
}

async function onMainWindowLoad({ window }, _reason) {
  await Zotero.__addonInstance__?.hooks.onMainWindowLoad(window);
}

async function onMainWindowUnload({ window }, _reason) {
  await Zotero.__addonInstance__?.hooks.onMainWindowUnload(window);
}

async function shutdown({ resourceURI, rootURI }, reason) {
  if (reason === APP_SHUTDOWN) {
    return;
  }
  if (!rootURI && resourceURI) {
    rootURI = resourceURI.spec;
  }
  const normalizedRoot =
    rootURI && rootURI.endsWith("/") ? rootURI : `${rootURI || ""}/`;

  if (typeof Zotero === "undefined") {
    Zotero = Components.classes["@zotero.org/Zotero;1"].getService(
      Components.interfaces.nsISupports,
    ).wrappedJSObject;
  }
  await Zotero.__addonInstance__?.hooks.onShutdown();

  Cc["@mozilla.org/intl/stringbundle;1"]
    .getService(Components.interfaces.nsIStringBundleService)
    .flushBundles();

  if (normalizedRoot !== "/") {
    Cu.unload(`${normalizedRoot}content/scripts/__addonRef__.js`);
  }

  if (chromeHandle) {
    chromeHandle.destruct();
    chromeHandle = null;
  }
}

async function uninstall(_data, _reason) {}
