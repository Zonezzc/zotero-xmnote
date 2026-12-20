import type { SyncConfirmDecision } from "../application/sync-executor";
import type { SyncPlan } from "../domain/models";

export function formatSyncPlanPreview(plan: SyncPlan): string {
  const lines = [
    `Active endpoint: ${plan.activeEndpoint}`,
    `Mode: ${plan.mode === "batch" ? "Batch sync" : "Single-book manual sync"}`,
    "",
    `Books to create: ${plan.booksToCreate.length}`,
    `Wishlist books to promote: ${plan.booksToPromote.length}`,
    `Physical books (protected, append only): ${plan.physicalBooksAppended.length}`,
    `Existing books (append only): ${plan.existingBooksAppended.length}`,
    `Ambiguous books (halted for review): ${plan.ambiguousBooks.length}`,
    "",
    `Notes to create: ${plan.notesToCreate.length}`,
    `Duplicate notes skipped: ${plan.notesSkippedDuplicate.length}`,
    `Placeholder images to backfill: ${plan.imagesToBackfill.length}`,
    `Pending image placeholders (no WebDAV): ${plan.pendingImagePlaceholders.length}`,
  ];

  if (plan.ambiguousBooks.length > 0) {
    lines.push("", "Ambiguous items skipped:");
    for (const book of plan.ambiguousBooks.slice(0, 5)) {
      lines.push(
        `- ${book.zoteroBook.title || book.zoteroBook.key}: ${book.reason}`,
      );
    }
    if (plan.ambiguousBooks.length > 5) {
      lines.push(`- ... and ${plan.ambiguousBooks.length - 5} more`);
    }
  }

  lines.push("", "Proceed with writing these changes to XMNote?");
  return lines.join("\n");
}

/**
 * Atomic Dry-Run confirmation dialog using Services.prompt (zero close-before-DOM-read races).
 * In single-manual mode with pending images, offers a default-OFF opt-in toggle to
 * download that single attachment on demand. Batch mode permanently forbids it.
 */
export async function confirmSyncPlan(
  plan: SyncPlan,
  win?: Window,
): Promise<SyncConfirmDecision> {
  const message = formatSyncPlanPreview(plan);
  const parent = (win ?? null) as unknown as mozIDOMWindowProxy;

  if (
    plan.mode === "single-manual" &&
    plan.pendingImagePlaceholders.length > 0
  ) {
    const checkState = { value: false };
    const proceed = Services.prompt.confirmCheck(
      parent,
      "XMnote Sync Preview",
      message,
      "Allow on-demand attachment download to render missing image/ink annotations (default OFF)",
      checkState,
    );
    return {
      proceed,
      allowOnDemandDownload: proceed && checkState.value,
    };
  }

  const proceed = Services.prompt.confirm(
    parent,
    "XMnote Sync Preview",
    message,
  );
  return {
    proceed,
    allowOnDemandDownload: false,
  };
}
