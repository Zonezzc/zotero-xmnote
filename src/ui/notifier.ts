import type { SyncExecutionReport } from "../domain/models";

export interface ProgressHandle {
  update(message: string): void;
  finish(message: string, closeAfterMs?: number): void;
  close(): void;
}

function getDefaultIcon(addonRef: string): string {
  return `chrome://${addonRef}/content/icons/favicon@0.5x.png`;
}

/**
 * Native Zotero.ProgressWindow wrapper (zero third-party toolkit dependency).
 */
export function showProgress(
  title: string,
  initialMessage: string,
  addonRef: string,
  win?: Window,
): ProgressHandle {
  const icon = getDefaultIcon(addonRef);
  try {
    const pw = new Zotero.ProgressWindow({
      window: win,
      closeOnClick: true,
    });
    pw.changeHeadline(title, icon);
    const line = new pw.ItemProgress(icon, initialMessage);
    pw.show();
    return {
      update(message: string): void {
        try {
          line.setText(message);
        } catch {
          // Ignore UI updates if the window was closed by the user.
        }
      },
      finish(message: string, closeAfterMs = 4000): void {
        try {
          line.setText(message);
          line.setProgress(100);
          pw.startCloseTimer(closeAfterMs);
        } catch {
          // Ignore UI updates if the window was closed by the user.
        }
      },
      close(): void {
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

export function showToast(
  title: string,
  message: string,
  addonRef: string,
  closeAfterMs = 3500,
  win?: Window,
): void {
  const icon = getDefaultIcon(addonRef);
  try {
    const pw = new Zotero.ProgressWindow({
      window: win,
      closeOnClick: true,
    });
    pw.changeHeadline(title, icon);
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
