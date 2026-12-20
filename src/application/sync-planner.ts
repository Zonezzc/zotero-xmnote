import { matchBook } from "../domain/book-matcher";
import {
  formatPendingImagePlaceholder,
  type ImageSourceProbes,
  isVisualAnnotationType,
  resolveAnnotationImageSource,
} from "../domain/image-policy";
import type {
  BookSyncPlan,
  NoteSyncAction,
  NoteSyncCandidate,
  ServerSnapshot,
  SyncMode,
  SyncPlan,
  XMNoteNote,
  XMNotePluginPrefs,
  ZoteroAnnotationRecord,
  ZoteroBookRecord,
} from "../domain/models";
import { classifyNoteCandidate } from "../domain/note-dedup";
import { resolveBookAction } from "../domain/promotion-policy";
import type { XMNoteClient } from "../infra/xmnote-client";

export interface BuildSyncPlanInput {
  zoteroBooks: ZoteroBookRecord[];
  client: XMNoteClient;
  prefs: XMNotePluginPrefs;
  mode: SyncMode;
  activeEndpoint: string;
  imageProbes: ImageSourceProbes;
  /**
   * Explicitly ignored (forced false) whenever mode === "batch".
   */
  allowOnDemandDownload?: boolean;
  nowMs?: number;
  onProgress?: (message: string) => void;
}

async function buildNoteCandidateFromAnnotation(input: {
  annotation: ZoteroAnnotationRecord;
  mode: SyncMode;
  allowOnDemandDownload: boolean;
  imageProbes: ImageSourceProbes;
  renderedAttachmentIds: Set<number>;
}): Promise<NoteSyncCandidate> {
  const { annotation, mode, allowOnDemandDownload, imageProbes } = input;
  const isVisual = isVisualAnnotationType(annotation.type);

  if (!isVisual) {
    return {
      kind: "annotation",
      sourceKey: annotation.key,
      annotationType: annotation.type,
      content: annotation.text,
      idea: annotation.comment,
      displayPosition: annotation.displayPosition,
      positionFingerprint: annotation.positionFingerprint,
      pageLabel: annotation.pageLabel,
      createdTime: annotation.dateAddedMs,
      tags: annotation.tags,
      isVisual: false,
      isPlaceholder: false,
    };
  }

  const resolution = await resolveAnnotationImageSource({
    annotation,
    mode,
    // Permanently disabled in batch mode to protect Nutstore WebDAV from throttling.
    allowOnDemandDownload: mode === "single-manual" && allowOnDemandDownload,
    probes: imageProbes,
    renderedAttachmentIds: input.renderedAttachmentIds,
  });

  if (resolution.status === "ready") {
    return {
      kind: "annotation",
      sourceKey: annotation.key,
      annotationType: annotation.type,
      content: annotation.text || "",
      idea: annotation.comment,
      displayPosition: annotation.displayPosition,
      positionFingerprint: annotation.positionFingerprint,
      pageLabel: annotation.pageLabel,
      createdTime: annotation.dateAddedMs,
      tags: annotation.tags,
      isVisual: true,
      isPlaceholder: false,
      imagePayload: resolution.payload,
    };
  }

  return {
    kind: "annotation",
    sourceKey: annotation.key,
    annotationType: annotation.type,
    content: formatPendingImagePlaceholder(annotation),
    idea: annotation.comment,
    displayPosition: annotation.displayPosition,
    positionFingerprint: annotation.positionFingerprint,
    pageLabel: annotation.pageLabel,
    createdTime: annotation.dateAddedMs,
    tags: annotation.tags,
    isVisual: true,
    isPlaceholder: true,
    pendingImageReason: resolution.reason,
  };
}

export async function loadServerSnapshot(
  client: XMNoteClient,
): Promise<ServerSnapshot> {
  const [books, groups, sources, tags] = await Promise.all([
    client.listAllBooks(),
    client.listGroups(),
    client.listSources(),
    client.listTags(),
  ]);
  return {
    books,
    groups,
    sources,
    tags,
    notesByBookId: {},
  };
}

/**
 * Pure Dry-Run planner: reads XMNote server state as single source of truth,
 * fetches remote notes ONLY for matched non-ambiguous target books, resolves
 * image/ink annotations via the 3-tier anti-WebDAV policy, and returns a
 * structured SyncPlan without issuing any write requests.
 */
export async function buildSyncPlan(
  input: BuildSyncPlanInput,
): Promise<SyncPlan> {
  const { zoteroBooks, client, prefs, mode, activeEndpoint, imageProbes } =
    input;
  const allowOnDemandDownload =
    mode === "single-manual" && Boolean(input.allowOnDemandDownload);
  const renderedAttachmentIds = new Set<number>();

  input.onProgress?.("Loading XMNote library snapshot...");
  const snapshot = await loadServerSnapshot(client);

  const bookPlans: BookSyncPlan[] = [];
  const booksToCreate: BookSyncPlan[] = [];
  const booksToPromote: BookSyncPlan[] = [];
  const physicalBooksAppended: BookSyncPlan[] = [];
  const existingBooksAppended: BookSyncPlan[] = [];
  const ambiguousBooks: BookSyncPlan[] = [];
  const notesToCreate: Array<{ bookKey: string; action: NoteSyncAction }> = [];
  const notesSkippedDuplicate: Array<{
    bookKey: string;
    action: NoteSyncAction;
  }> = [];
  const imagesToBackfill: Array<{ bookKey: string; action: NoteSyncAction }> =
    [];
  const pendingImagePlaceholders: Array<{
    bookKey: string;
    action: NoteSyncAction;
  }> = [];

  for (const zoteroBook of zoteroBooks) {
    const match = matchBook(zoteroBook, snapshot.books);
    const decision = resolveBookAction({
      zoteroBook,
      match,
      snapshot,
      prefs,
      nowMs: input.nowMs,
    });

    if (decision.action === "ambiguous") {
      const plan: BookSyncPlan = {
        zoteroBook,
        action: "ambiguous",
        ambiguousCandidates: decision.ambiguousCandidates,
        reason: decision.reason,
        notes: [],
      };
      bookPlans.push(plan);
      ambiguousBooks.push(plan);
      continue;
    }

    // Server-as-source-of-truth: fetch remote notes ONLY for matched target books.
    let remoteNotes: XMNoteNote[] = [];
    if (decision.remoteBook) {
      input.onProgress?.(
        `Loading existing notes for "${zoteroBook.title || zoteroBook.key}"...`,
      );
      remoteNotes = await client.listAllBookNotes(decision.remoteBook.id);
      snapshot.notesByBookId[decision.remoteBook.id] = remoteNotes;
    }

    const candidates: NoteSyncCandidate[] = [];
    for (const attachment of zoteroBook.attachments) {
      for (const annotation of attachment.annotations) {
        candidates.push(
          await buildNoteCandidateFromAnnotation({
            annotation,
            mode,
            allowOnDemandDownload,
            imageProbes,
            renderedAttachmentIds,
          }),
        );
      }
    }
    for (const itemNote of zoteroBook.notes) {
      candidates.push({
        kind: "item-note",
        sourceKey: itemNote.key,
        annotationType: "item-note",
        content: itemNote.text,
        idea: "",
        displayPosition: "",
        positionFingerprint: "",
        pageLabel: "",
        createdTime: itemNote.dateAddedMs,
        tags: itemNote.tags,
        isVisual: false,
        isPlaceholder: false,
      });
    }

    const noteActions: NoteSyncAction[] = candidates.map((candidate) =>
      classifyNoteCandidate(candidate, remoteNotes),
    );

    const plan: BookSyncPlan = {
      zoteroBook,
      action: decision.action,
      matchTier: decision.matchTier,
      remoteBook: decision.remoteBook,
      reason: decision.reason,
      createPayload: decision.createPayload,
      patchPayload: decision.patchPayload,
      moveToGroup: decision.moveToGroup,
      notes: noteActions,
    };
    bookPlans.push(plan);

    switch (plan.action) {
      case "create-book":
        booksToCreate.push(plan);
        break;
      case "promote-wishlist":
        booksToPromote.push(plan);
        break;
      case "append-physical":
        physicalBooksAppended.push(plan);
        break;
      case "append-existing":
        existingBooksAppended.push(plan);
        break;
    }

    for (const action of noteActions) {
      if (action.kind === "create") {
        notesToCreate.push({ bookKey: zoteroBook.key, action });
      } else if (action.kind === "create-placeholder") {
        pendingImagePlaceholders.push({ bookKey: zoteroBook.key, action });
      } else if (action.kind === "backfill-image") {
        imagesToBackfill.push({ bookKey: zoteroBook.key, action });
      } else if (action.kind === "skip-duplicate") {
        notesSkippedDuplicate.push({ bookKey: zoteroBook.key, action });
      }
    }
  }

  return {
    mode,
    activeEndpoint,
    books: bookPlans,
    booksToCreate,
    booksToPromote,
    physicalBooksAppended,
    existingBooksAppended,
    ambiguousBooks,
    notesToCreate,
    notesSkippedDuplicate,
    imagesToBackfill,
    pendingImagePlaceholders,
  };
}
