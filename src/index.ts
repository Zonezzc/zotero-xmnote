import { config } from "../package.json";
import Addon from "./addon";

const zoteroGlobal =
  typeof Zotero !== "undefined"
    ? Zotero
    : (Cc["@zotero.org/Zotero;1"].getService(Ci.nsISupports)
        .wrappedJSObject as _ZoteroTypes.Zotero);

// @ts-expect-error - Plugin instance is dynamically attached to Zotero
if (!zoteroGlobal[config.addonInstance]) {
  _globalThis.addon = new Addon();
  // @ts-expect-error - Plugin instance is dynamically attached to Zotero
  zoteroGlobal[config.addonInstance] = _globalThis.addon;
}
