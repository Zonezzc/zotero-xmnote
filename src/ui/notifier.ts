import type { SyncExecutionReport } from "../domain/models";

export interface ProgressHandle {
  update(message: string): void;
  finish(message: string, closeAfterMs?: number): void;
  close(): void;
}

/**
 * Native Zotero.ProgressWindow wrapper (zero third-party toolkit dependency).
 * Uses valid Zotero icon keys (never chrome:// URLs).
 */
export function showProgress(
  title: string,
  initialMessage: string,
  _addonRef: string,
  win?: Window,
): ProgressHandle {
  try {
    const pw = new Zotero.ProgressWindow({
      window: win,
      closeOnClick: true,
    });
    pw.changeHeadline(title);
    const line = new pw.ItemProgress("book", initialMessage);
    pw.show();
    let closed = false;
    return {
      update(message: string): void {
        if (closed) {
          return;
        }
        try {
          line.setText(message);
        } catch {
          // Ignore UI updates if the window was closed by the user.
        }
      },
      finish(message: string, closeAfterMs = 4000): void {
        if (closed) {
          return;
        }
        try {
          line.setText(message);
          line.setProgress(100);
          pw.startCloseTimer(closeAfterMs);
        } catch {
          // Ignore UI updates if the window was closed by the user.
        }
      },
      close(): void {
        if (closed) {
          return;
        }
        closed = true;
        try {
          pw.close();
        } catch {
          // Ignore close errors.
        }
      },
    };
  } catch {
    return {
      update: () => undefined,
      finish: () => undefined,
      close: () => undefined,
    };
  }
}

export type ProgressFactory = (
  title: string,
  initialMessage: string,
  addonRef: string,
  win?: Window,
) => ProgressHandle;

export interface SyncProgressController {
  update(message: string): void;
  confirmWithProgress<T extends { proceed: boolean }>(
    confirm: () => Promise<T>,
    confirmedInitialMessage?: string,
  ): Promise<T>;
  finishReport(report: SyncExecutionReport): void;
  fail(message: string, closeAfterMs?: number): void;
  close(): void;
}

export function createSyncProgressController(options: {
  title: string;
  initialMessage: string;
  addonRef: string;
  win?: Window;
  openProgress?: ProgressFactory;
}): SyncProgressController {
  const openProgress = options.openProgress ?? showProgress;
  let active: ProgressHandle | undefined = openProgress(
    options.title,
    options.initialMessage,
    options.addonRef,
    options.win,
  );

  const closeActive = (): void => {
    if (active) {
      const handle = active;
      active = undefined;
      handle.close();
    }
  };

  return {
    update(message: string): void {
      active?.update(message);
    },

    async confirmWithProgress<T extends { proceed: boolean }>(
      confirm: () => Promise<T>,
      confirmedInitialMessage = "Syncing to XMNote...",
    ): Promise<T> {
      closeActive();
      const decision = await confirm();
      if (decision.proceed) {
        active = openProgress(
          options.title,
          confirmedInitialMessage,
          options.addonRef,
          options.win,
        );
      }
      return decision;
    },

    finishReport(report: SyncExecutionReport): void {
      if (report.status === "cancelled") {
        closeActive();
        return;
      }
      const summary = formatSyncReportSummary(report);
      const closeAfterMs = report.status === "offline" ? 5000 : 4000;
      if (!active) {
        active = openProgress(
          options.title,
          summary,
          options.addonRef,
          options.win,
        );
      }
      const handle = active;
      active = undefined;
      handle.finish(summary, closeAfterMs);
    },

    fail(message: string, closeAfterMs = 5000): void {
      if (!active) {
        active = openProgress(
          options.title,
          message,
          options.addonRef,
          options.win,
        );
      }
      const handle = active;
      active = undefined;
      handle.finish(message, closeAfterMs);
    },

    close(): void {
      closeActive();
    },
  };
}

export function showToast(
  title: string,
  message: string,
  _addonRef: string,
  closeAfterMs = 3500,
  win?: Window,
): void {
  try {
    const pw = new Zotero.ProgressWindow({
      window: win,
      closeOnClick: true,
    });
    pw.changeHeadline(title);
    pw.addDescription(message);
    pw.show();
    pw.startCloseTimer(closeAfterMs);
  } catch {
    // Non-blocking toast fallback: ignore if no window is active.
  }
}

export function formatSyncReportSummary(report: SyncExecutionReport): string {
  if (report.status === "cancelled") {
    return "Sync cancelled. No changes were written.";
  }
  if (report.status === "offline") {
    return `Both XMNote endpoints are unreachable. Queued ${report.queuedOfflineKeys.length} item(s) for retry.`;
  }
  const parts = [
    `Books created: ${report.createdBooks}`,
    `Promoted: ${report.promotedBooks}`,
    `Notes created: ${report.createdNotes}`,
    `Placeholders: ${report.createdPlaceholders}`,
    `Images backfilled: ${report.backfilledImages}`,
    `Skipped dupes: ${report.skippedDuplicates}`,
  ];
  if (report.ambiguousBooks > 0) {
    parts.push(`Ambiguous skipped: ${report.ambiguousBooks}`);
  }
  if (report.imageQuotaCircuitBroken) {
    parts.push("Image uploads degraded (40007)");
  }
  if (report.warnings.length > 0) {
    parts.push(`Warnings: ${report.warnings.length}`);
  }
  if (report.errors.length > 0) {
    parts.push(`Errors: ${report.errors.length}`);
  }
  return parts.join(" | ");
}

/**
 * One-time non-destructive migration notice shown when legacy v1 preferences
 * are detected. Never reads, copies, overwrites, or logs legacy values.
 */
export function showLegacyMigrationNotice(win?: Window): void {
  try {
    Services.prompt.alert(
      (win ?? null) as unknown as mozIDOMWindowProxy,
      "Zotero XMnote v2 Migration Notice",
      [
        "Detected legacy v1 preferences (extensions.zotero.zonezzc.*).",
        "",
        "v2.0 uses an isolated configuration namespace (extensions.zotero.xmnote.v2.*)",
        "and connects directly to the XMNote Web API v1.",
        "",
        "Legacy values were NOT copied or overwritten.",
        "Please open Settings -> XMnote to configure your primary/fallback endpoints",
        "and Access Code.",
      ].join("\n"),
    );
  } catch {
    // Ignore alert failures in headless environments.
  }
}
