import { assert } from "chai";

describe("Zotero XMnote v2 lifecycle integration", function () {
  it("runs on Zotero 8, 9, 10, or 11", function () {
    const major = Number.parseInt(Zotero.version.split(".")[0], 10);
    assert.include([8, 9, 10, 11], major);
  });

  it("initializes v2 runtime cleanly", function () {
    const plugin = (Zotero as unknown as Record<string, any>).zonezzc;
    assert.isTrue(plugin?.data?.initialized);
    assert.exists(plugin?.runtime?.prefsStore);
    assert.exists(plugin?.runtime?.proxyFilter);
    assert.exists(plugin?.runtime?.windowRegistry);
    assert.exists(plugin?.runtime?.menuManager);
  });

  it("registers main/library/item menu exactly once without duplicates", function () {
    const menuManager = (Zotero as any).MenuManager;
    const options = menuManager?._menuManager?.options ?? [];
    const itemMenus = options.filter(
      (opt: any) =>
        opt.pluginID === "zotero-xmnote" && opt.target === "main/library/item",
    );
    assert.equal(itemMenus.length, 1);
  });
});
