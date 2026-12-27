import { BusinessCodeError, DualEndpointOfflineError } from "../domain/errors";
import {
  formatPendingImagePlaceholder,
  type ImageSourceProbes,
} from "../domain/image-policy";
import type {
  NoteSyncCandidate,
  SyncExecutionError,
  SyncExecutionReport,
  SyncMode,
  SyncPlan,
  XMNoteBatchMoveBooksRequest,
  XMNotePluginPrefs,
  ZoteroAnnotationType,
  ZoteroBookRecord,
} from "../domain/models";
import {
  type ImageDownscaleHook,
  TransactionalImageUploader,
} from "../infra/image-uploader";
import type { RedactedLogger } from "../infra/redacted-logger";
import type { RetryQueueStore } from "../infra/retry-queue-store";
import type { XMNoteClient } from "../infra/xmnote-client";
import { executeImageBackfill } from "./image-backfill";
import { buildSyncPlan } from "./sync-planner";

export interface SyncConfirmDecision {
  proceed: boolean;
  /**
   * Only honored in single-manual mode. Permanently ignored in batch mode.
   */
  allowOnDemandDownload?: boolean;
}

export interface ExecuteSyncInput {
  zoteroBooks: ZoteroBookRecord[];
  client: XMNoteClient;
  prefs: XMNotePluginPrefs;
  mode: SyncMode;
  imageProbes: ImageSourceProbes;
  retryQueue: RetryQueueStore;
  logger: RedactedLogger;
  downscaleImage?: ImageDownscaleHook;
  confirmPlan?: (plan: SyncPlan) => Promise<SyncConfirmDecision>;
  nowMs?: number;
  onProgress?: (message: string) => void;
}

function buildPlaceholderFallbackText(candidate: NoteSyncCandidate): string {
  if (candidate.content.trim()) {
    return candidate.content;
  }
  const type: ZoteroAnnotationType =
    candidate.annotationType === "ink" ? "ink" : "image";
  return formatPendingImagePlaceholder({
    type,
    pageLabel: candidate.pageLabel,
  });
}

function extractErrorCode(error: unknown): number | undefined {
  if (error && typeof error === "object" && "businessCode" in error) {
    const code = (error as { businessCode?: unknown }).businessCode;
    return typeof code === "number" ? code : undefined;
  }
  return undefined;
}

export async function executeSyncSession(
  input: ExecuteSyncInput,
): Promise<SyncExecutionReport> {
  const { zoteroBooks, client, prefs, mode, retryQueue, logger } = input;
  const nowMs = input.nowMs ?? Date.now();
  const allKeys = zoteroBooks.map((b) => b.key);

  const report: SyncExecutionReport = {
    status: "completed",
    createdBooks: 0,
    promotedBooks: 0,
    createdNotes: 0,
    createdPlaceholders: 0,
    backfilledImages: 0,
    skippedDuplicates: 0,
    ambiguousBooks: 0,
    queuedOfflineKeys: [],
    imageQuotaCircuitBroken: false,
    warnings: [],
    errors: [],
  };

  if (zoteroBooks.length === 0) {
    return report;
  }

  // Step 1: Pre-flight dual-endpoint probe
  let activeEndpoint: string;
  try {
    input.onProgress?.("Probing XMNote endpoints...");
    const probed = await client.getAccessAuth();
    activeEndpoint = probed.endpoint;
    report.activeEndpoint = activeEndpoint;
  } catch (error) {
    if (error instanceof DualEndpointOfflineError) {
      await retryQueue.enqueue(allKeys, "dual-endpoint-offline", nowMs);
      report.status = "offline";
      report.queuedOfflineKeys = allKeys;
      report.errors.push({
        itemKey: "*",
        stage: "probe",
        message: error.message,
      });
      logger.warn("Both XMNote endpoints offline; queued item keys for retry", {
        count: allKeys.length,
      });
      return report;
    }
    throw error;
  }

  // Step 2: Dry-Run plan generation (zero writes)
  let plan: SyncPlan;
  try {
    plan = await buildSyncPlan({
      zoteroBooks,
      client,
      prefs,
      mode,
      activeEndpoint,
      imageProbes: input.imageProbes,
      allowOnDemandDownload: false,
      nowMs,
      onProgress: input.onProgress,
    });
  } catch (error) {
    if (error instanceof DualEndpointOfflineError) {
      await retryQueue.enqueue(allKeys, "dual-endpoint-offline", nowMs);
      report.status = "offline";
      report.queuedOfflineKeys = allKeys;
      report.errors.push({
        itemKey: "*",
        stage: "plan",
        message: error.message,
      });
      logger.warn(
        "XMNote went offline during sync planning; queued item keys for retry",
        { count: allKeys.length },
      );
      return report;
    }
    throw error;
  }

  // Step 3: Confirmation gate (and optional explicit single-book download re-plan)
  if (input.confirmPlan) {
    const decision = await input.confirmPlan(plan);
    if (!decision.proceed) {
      report.status = "cancelled";
      return report;
    }
    if (
      mode === "single-manual" &&
      decision.allowOnDemandDownload &&
      plan.pendingImagePlaceholders.length > 0
    ) {
      try {
        plan = await buildSyncPlan({
          zoteroBooks,
          client,
          prefs,
          mode: "single-manual",
          activeEndpoint,
          imageProbes: input.imageProbes,
          allowOnDemandDownload: true,
          nowMs,
          onProgress: input.onProgress,
        });
      } catch (error) {
        if (error instanceof DualEndpointOfflineError) {
          await retryQueue.enqueue(allKeys, "dual-endpoint-offline", nowMs);
          report.status = "offline";
          report.queuedOfflineKeys = allKeys;
          report.errors.push({
            itemKey: "*",
            stage: "plan",
            message: error.message,
          });
          logger.warn(
            "XMNote went offline during single-book re-plan; queued item keys for retry",
            { count: allKeys.length },
          );
          return report;
        }
        throw error;
      }
    }
  }

  report.ambiguousBooks = plan.ambiguousBooks.length;
  report.skippedDuplicates = plan.notesSkippedDuplicate.length;
  input.onProgress?.("Syncing to XMNote...");

  // Step 4: Execute plan with batch-scoped image upload circuit-breaker
  const uploader = new TransactionalImageUploader({
    client,
    logger,
    downscaleImage: input.downscaleImage,
  });
  const succeededKeys: string[] = [];
  const offlineKeys: string[] = [];
  const errors: SyncExecutionError[] = [];

  for (const bookPlan of plan.books) {
    const itemKey = bookPlan.zoteroBook.key;
    if (bookPlan.action === "ambiguous") {
      logger.warn("Skipped ambiguous book pending manual review", {
        itemKey,
        title: bookPlan.zoteroBook.title,
        reason: bookPlan.reason,
      });
      continue;
    }

    try {
      let targetBookId = bookPlan.remoteBook?.id;

      if (bookPlan.action === "create-book" && bookPlan.createPayload) {
        input.onProgress?.(`Creating book "${bookPlan.zoteroBook.title}"...`);
        const created = await client.createBook(bookPlan.createPayload);
        targetBookId = created.id;
        report.createdBooks += 1;
      } else if (
        bookPlan.action === "promote-wishlist" &&
        bookPlan.remoteBook
      ) {
        input.onProgress?.(
          `Promoting wishlist book "${bookPlan.zoteroBook.title}"...`,
        );
        targetBookId = bookPlan.remoteBook.id;
        if (
          bookPlan.patchPayload &&
          Object.keys(bookPlan.patchPayload).length > 0
        ) {
          await client.patchBook(targetBookId, bookPlan.patchPayload);
        }
        if (bookPlan.moveToGroup) {
          const movePayload: XMNoteBatchMoveBooksRequest = {
            ids: [targetBookId],
            targetGroupId: bookPlan.moveToGroup.targetGroupId,
          };
          if (bookPlan.moveToGroup.sourceGroupId !== undefined) {
            movePayload.sourceGroupId = bookPlan.moveToGroup.sourceGroupId;
          }
          try {
            await client.batchMoveBooksToGroup(movePayload);
          } catch (error) {
            if (
              error instanceof BusinessCodeError &&
              error.businessCode === 50001
            ) {
              const warning = `Group move skipped for "${bookPlan.zoteroBook.title || itemKey}" (bookId=${targetBookId}, targetGroupId=${bookPlan.moveToGroup.targetGroupId}): XMNote server returned 50001`;
              report.warnings.push(warning);
              logger.warn(
                "XMNote server rejected group move with 50001; continuing note sync",
                {
                  itemKey,
                  bookId: targetBookId,
                  targetGroupId: bookPlan.moveToGroup.targetGroupId,
                  sourceGroupId: bookPlan.moveToGroup.sourceGroupId,
                  businessCode: error.businessCode,
                  businessMessage: error.businessMessage,
                },
              );
            } else {
              throw error;
            }
          }
        }
        report.promotedBooks += 1;
      }

      if (targetBookId === undefined) {
        continue;
      }

      for (const noteAction of bookPlan.notes) {
        if (noteAction.kind === "skip-duplicate") {
          continue;
        }

        if (noteAction.kind === "backfill-image") {
          const payload = noteAction.candidate.imagePayload;
          if (!payload) {
            continue;
          }
          const result = await executeImageBackfill({
            client,
            uploader,
            targetNoteId: noteAction.targetNoteId,
            imagePayload: payload,
          });
          if (result.status === "backfilled") {
            report.backfilledImages += 1;
          } else if (result.status === "quota-circuit-broken") {
            report.imageQuotaCircuitBroken = true;
          }
          continue;
        }

        if (noteAction.kind === "create-placeholder") {
          await client.createNote({
            bookId: targetBookId,
            content: buildPlaceholderFallbackText(noteAction.candidate),
            idea: noteAction.candidate.idea || undefined,
            position: noteAction.candidate.displayPosition || undefined,
            createdTime: noteAction.candidate.createdTime || nowMs,
          });
          report.createdPlaceholders += 1;
          continue;
        }

        // noteAction.kind === "create"
        const candidate = noteAction.candidate;
        if (candidate.isVisual && candidate.imagePayload) {
          const uploadResult = await uploader.uploadAndCommit(
            [candidate.imagePayload],
            async (imageUrls, uploadedTicketIds) =>
              client.createNote({
                bookId: targetBookId,
                content: candidate.content || undefined,
                idea: candidate.idea || undefined,
                position: candidate.displayPosition || undefined,
                imageUrls,
                uploadedTicketIds,
                createdTime: candidate.createdTime || nowMs,
              }),
          );
          if (uploadResult.status === "committed") {
            report.createdNotes += 1;
          } else {
            report.imageQuotaCircuitBroken = true;
            await client.createNote({
              bookId: targetBookId,
              content: buildPlaceholderFallbackText(candidate),
              idea: candidate.idea || undefined,
              position: candidate.displayPosition || undefined,
              createdTime: candidate.createdTime || nowMs,
            });
            report.createdPlaceholders += 1;
          }
          continue;
        }

        await client.createNote({
          bookId: targetBookId,
          content: candidate.content || undefined,
          idea: candidate.idea || undefined,
          position: candidate.displayPosition || undefined,
          createdTime: candidate.createdTime || nowMs,
        });
        report.createdNotes += 1;
      }

      succeededKeys.push(itemKey);
    } catch (error) {
      if (error instanceof DualEndpointOfflineError) {
        offlineKeys.push(itemKey);
      }
      errors.push({
        itemKey,
        stage: bookPlan.action,
        message: error instanceof Error ? error.message : String(error),
        code: extractErrorCode(error),
      });
      logger.error("Failed syncing book", { itemKey, error });
    }
  }

  if (succeededKeys.length > 0) {
    await retryQueue.remove(succeededKeys);
  }
  if (offlineKeys.length > 0) {
    await retryQueue.enqueue(offlineKeys, "dual-endpoint-offline", nowMs);
  }

  report.queuedOfflineKeys = offlineKeys;
  report.errors = errors;
  if (errors.length > 0) {
    report.status =
      offlineKeys.length === allKeys.length ? "offline" : "partial";
  }

  return report;
}
