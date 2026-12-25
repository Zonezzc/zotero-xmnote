export interface WindowLike {
  MozXULElement?: {
    insertFTLIfNeeded?(filename: string): void;
  };
  ZoteroPane?: ZoteroPaneLike;
}

export interface ZoteroPaneLike {
  libraryView?: unknown;
  collectionsView?: unknown;
  getSelectedItems?(): unknown[];
  getSelectedCollections?(asID?: boolean): unknown[];
  getSelectedCollection?(asID?: boolean): unknown;
}

export interface WindowController<TWindow extends WindowLike = WindowLike> {
  readonly window: TWindow;
  readonly cleanups: Array<() => void>;
}

export interface EventLike {
  target?: {
    ownerDocument?: {
      defaultView?: WindowLike | null;
    } | null;
  } | null;
  currentTarget?: {
    ownerDocument?: {
      defaultView?: WindowLike | null;
    } | null;
  } | null;
  view?: WindowLike | null;
}

/**
 * Per-window lifecycle registry for Zotero 8–11 multi-window compliance.
 * Unloading one window cleans up ONLY that window's resources and NEVER
 * touches sibling windows or global app-level registrations.
 */
export class WindowRegistry<TWindow extends WindowLike = WindowLike> {
  private readonly controllers = new Map<TWindow, WindowController<TWindow>>();
  private readonly ftlFilename: string;

  constructor(ftlFilename: string) {
    this.ftlFilename = ftlFilename;
  }

  public registerWindow(win: TWindow): WindowController<TWindow> {
    const existing = this.controllers.get(win);
    if (existing) {
      return existing;
    }
    win.MozXULElement?.insertFTLIfNeeded?.(this.ftlFilename);
    const controller: WindowController<TWindow> = {
      window: win,
      cleanups: [],
    };
    this.controllers.set(win, controller);
    return controller;
  }

  public getController(win: TWindow): WindowController<TWindow> | undefined {
    return this.controllers.get(win);
  }

  public addCleanup(win: TWindow, cleanup: () => void): void {
    const controller = this.registerWindow(win);
    controller.cleanups.push(cleanup);
  }

  public getRegisteredCount(): number {
    return this.controllers.size;
  }

  public getWindows(): TWindow[] {
    return Array.from(this.controllers.keys());
  }

  public unregisterWindow(win: TWindow): boolean {
    const controller = this.controllers.get(win);
    if (!controller) {
      return false;
    }
    this.controllers.delete(win);
    while (controller.cleanups.length > 0) {
      const fn = controller.cleanups.pop();
      try {
        fn?.();
      } catch {
        // Isolate cleanup errors so remaining callbacks still run.
      }
    }
    return true;
  }

  public disposeAll(): void {
    for (const win of Array.from(this.controllers.keys())) {
      this.unregisterWindow(win);
    }
  }

  /**
   * Resolves the triggering window strictly from the event target / ownerDocument
   * or an explicit fallback window (never from a globally cached ZoteroPane).
   */
  public resolveWindowFromEvent(
    event?: EventLike,
    fallbackWin?: TWindow,
  ): TWindow | undefined {
    const view =
      event?.target?.ownerDocument?.defaultView ??
      event?.currentTarget?.ownerDocument?.defaultView ??
      event?.view;
    if (view) {
      return view as TWindow;
    }
    return fallbackWin;
  }

  public resolveZoteroPaneFromEvent(
    event?: EventLike,
    fallbackWin?: TWindow,
  ): ZoteroPaneLike | undefined {
    const win = this.resolveWindowFromEvent(event, fallbackWin);
    return win?.ZoteroPane;
  }
}
