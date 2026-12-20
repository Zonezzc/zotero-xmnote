import type { RedactedLogger } from "../infra/redacted-logger";
import type {
  EventLike,
  WindowLike,
  WindowRegistry,
} from "../zotero/window-registry";

export interface MenuActionHandlers {
  syncSelectedItems(items: Zotero.Item[], win?: Window): Promise<void>;
  syncCollection(collection: Zotero.Collection, win?: Window): Promise<void>;
  retryOfflineQueue(win?: Window): Promise<void>;
}

export interface CollectionTreeRowLike {
  isCollection?: () => boolean;
  ref?: unknown;
}

export interface CollectionMenuContextLike {
  collectionTreeRows?: ReadonlyArray<CollectionTreeRowLike>;
}

/**
 * Resolves a single selected Zotero collection from Zotero 10's plural
 * `context.collectionTreeRows` array without touching the removed singular
 * property (which throws when multiple rows are selected).
 */
export function extractSingleCollectionFromContext(
  context: CollectionMenuContextLike,
): Zotero.Collection | undefined {
  const rows = context.collectionTreeRows ?? [];
  if (rows.length !== 1) {
    return undefined;
  }
  const row = rows[0];
  if (row?.isCollection?.() && row.ref) {
    return row.ref as Zotero.Collection;
  }
  return undefined;
}

function getSelectedRegularItemsFromPane(
  event: Event,
  windowRegistry: WindowRegistry,
): { items: Zotero.Item[]; win?: Window } {
  const win = windowRegistry.resolveWindowFromEvent(event as EventLike) as
    | Window
    | undefined;
  const pane = windowRegistry.resolveZoteroPaneFromEvent(event as EventLike);
  const rawItems = pane?.getSelectedItems?.() ?? [];
  const items = (rawItems as Zotero.Item[]).filter(
    (item) => item && !item.deleted && item.isRegularItem?.(),
  );
  return { items, win };
}

function getSelectedCollectionFromPane(
  event: Event,
  windowRegistry: WindowRegistry,
): { collection?: Zotero.Collection; win?: Window } {
  const win = windowRegistry.resolveWindowFromEvent(event as EventLike) as
    | Window
    | undefined;
  const pane = windowRegistry.resolveZoteroPaneFromEvent(event as EventLike);
  const col = pane?.getSelectedCollection?.() as Zotero.Collection | undefined;
  return { collection: col, win };
}

/**
 * Single app-level menu registration via native Zotero 8+ `Zotero.MenuManager`.
 * Registers each target (tools menubar, item context, collection context) ONCE,
 * eliminating duplicate `main/library/item` entries from v1.
 */
export class XMNoteMenuManager {
  private readonly pluginID: string;
  private readonly addonRef: string;
  private readonly windowRegistry: WindowRegistry;
  private readonly handlers: MenuActionHandlers;
  private readonly logger: RedactedLogger;
  private registeredMenuIDs: string[] = [];

  constructor(options: {
    pluginID: string;
    addonRef: string;
    windowRegistry: WindowRegistry;
    handlers: MenuActionHandlers;
    logger: RedactedLogger;
  }) {
    this.pluginID = options.pluginID;
    this.addonRef = options.addonRef;
    this.windowRegistry = options.windowRegistry;
    this.handlers = options.handlers;
    this.logger = options.logger;
  }

  public register(): void {
    this.unregister();
    const menuManager = Zotero.MenuManager;
    if (typeof menuManager?.registerMenu !== "function") {
      this.logger.warn("Zotero.MenuManager.registerMenu is unavailable");
      return;
    }

    const icon = `chrome://${this.addonRef}/content/icons/favicon@0.5x.png`;

    const toolsMenuID = menuManager.registerMenu({
      menuID: "tools-menu",
      pluginID: this.pluginID,
      target: "main/menubar/tools",
      menus: [
        { menuType: "separator" },
        {
          menuType: "menuitem",
          l10nID: `${this.addonRef}-menu-sync-selected`,
          icon,
          onCommand: async (event) => {
            const { items, win } = getSelectedRegularItemsFromPane(
              event,
              this.windowRegistry,
            );
            await this.handlers.syncSelectedItems(items, win);
          },
        },
        {
          menuType: "menuitem",
          l10nID: `${this.addonRef}-menu-sync-collection`,
          icon,
          onCommand: async (event) => {
            const { collection, win } = getSelectedCollectionFromPane(
              event,
              this.windowRegistry,
            );
            if (collection) {
              await this.handlers.syncCollection(collection, win);
            }
          },
        },
        {
          menuType: "menuitem",
          l10nID: `${this.addonRef}-menu-retry-queue`,
          icon,
          onCommand: async (event) => {
            const win = this.windowRegistry.resolveWindowFromEvent(
              event as EventLike,
            ) as Window | undefined;
            await this.handlers.retryOfflineQueue(win);
          },
        },
      ],
    });
    if (toolsMenuID) {
      this.registeredMenuIDs.push(toolsMenuID);
    }

    // Single registration point for main/library/item
    const itemMenuID = menuManager.registerMenu({
      menuID: "item-context-menu",
      pluginID: this.pluginID,
      target: "main/library/item",
      menus: [
        {
          menuType: "menuitem",
          l10nID: `${this.addonRef}-menu-sync-selected`,
          icon,
          onShowing: (_event, context) => {
            const hasRegular =
              context.items?.some(
                (item) => item && !item.deleted && item.isRegularItem(),
              ) ?? false;
            context.setVisible(hasRegular);
          },
          onCommand: async (event, context) => {
            const fallbackWin = context.menuElem?.ownerDocument?.defaultView as
              | WindowLike
              | undefined;
            const win = this.windowRegistry.resolveWindowFromEvent(
              event as EventLike,
              fallbackWin,
            ) as Window | undefined;
            const items = (context.items ?? []).filter(
              (item) => item && !item.deleted && item.isRegularItem(),
            );
            await this.handlers.syncSelectedItems(items, win);
          },
        },
      ],
    });
    if (itemMenuID) {
      this.registeredMenuIDs.push(itemMenuID);
    }

    const collectionMenuID = menuManager.registerMenu({
      menuID: "collection-context-menu",
      pluginID: this.pluginID,
      target: "main/library/collection",
      menus: [
        {
          menuType: "menuitem",
          l10nID: `${this.addonRef}-menu-sync-collection`,
          icon,
          onShowing: (_event, context) => {
            const col = extractSingleCollectionFromContext(
              context as unknown as CollectionMenuContextLike,
            );
            context.setVisible(Boolean(col));
          },
          onCommand: async (event, context) => {
            const fallbackWin = context.menuElem?.ownerDocument?.defaultView as
              | WindowLike
              | undefined;
            const win = this.windowRegistry.resolveWindowFromEvent(
              event as EventLike,
              fallbackWin,
            ) as Window | undefined;
            const col = extractSingleCollectionFromContext(
              context as unknown as CollectionMenuContextLike,
            );
            if (col) {
              await this.handlers.syncCollection(col, win);
            }
          },
        },
      ],
    });
    if (collectionMenuID) {
      this.registeredMenuIDs.push(collectionMenuID);
    }

    this.logger.info("Registered native Zotero.MenuManager menus", {
      count: this.registeredMenuIDs.length,
    });
  }

  public unregister(): void {
    const menuManager = Zotero.MenuManager;
    if (typeof menuManager?.unregisterMenu === "function") {
      for (const menuID of this.registeredMenuIDs) {
        try {
          menuManager.unregisterMenu(menuID);
        } catch (error) {
          this.logger.warn("Failed to unregister menu", { menuID, error });
        }
      }
    }
    this.registeredMenuIDs = [];
  }
}
