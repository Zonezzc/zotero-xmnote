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

  try {
    const ctx = { rootURI: normalizedRoot };
    ctx._globalThis = ctx;

    const scriptUrl = `${normalizedRoot}content/scripts/__addonRef__.js`;
    if (typeof Services.scriptloader.loadSubScriptWithOptions === "function") {
      // Gecko 153 (Mozilla bug 1974213) requires allowUnsafeURL: true for jar:file: plugin scripts.
      Services.scriptloader.loadSubScriptWithOptions(scriptUrl, {
        target: ctx,
        ignoreCache: true,
        allowUnsafeURL: true,
      });
    } else {
      Services.scriptloader.loadSubScript(scriptUrl, ctx);
    }
    await Zotero.__addonInstance__.hooks.onStartup();
  } catch (err) {
    if (chromeHandle) {
      chromeHandle.destruct();
      chromeHandle = null;
    }
    throw err;
  }
}

async function onMainWindowLoad({ window }, _reason) {
  await Zotero.__addonInstance__?.hooks.onMainWindowLoad(window);
}

async function onMainWindowUnload({ window }, _reason) {
  await Zotero.__addonInstance__?.hooks.onMainWindowUnload(window);
}

async function shutdown(_data, reason) {
  if (reason === APP_SHUTDOWN) {
    return;
  }

  try {
    if (typeof Zotero === "undefined") {
      Zotero = Components.classes["@zotero.org/Zotero;1"].getService(
        Components.interfaces.nsISupports,
      ).wrappedJSObject;
    }
    await Zotero.__addonInstance__?.hooks.onShutdown();

    Cc["@mozilla.org/intl/stringbundle;1"]
      .getService(Components.interfaces.nsIStringBundleService)
      .flushBundles();
  } finally {
    if (chromeHandle) {
      chromeHandle.destruct();
      chromeHandle = null;
    }
  }
}

async function uninstall(_data, _reason) {}
