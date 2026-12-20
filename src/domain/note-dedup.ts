import { isOwnPlaceholderNote, PLACEHOLDER_MARKER } from "./image-policy";
import type { NoteSyncAction, NoteSyncCandidate, XMNoteNote } from "./models";
import { diceBigramSimilarity, normalizeCompactText } from "./text-normalize";

export const TIMESTAMP_WINDOW_MS = 2000;
export const LAYER2_SIMILARITY_THRESHOLD = 0.6;
export const OCR_MIN_CONTENT_LENGTH = 15;
export const OCR_BIGRAM_THRESHOLD = 0.88;

export function normalizePositionForCompare(pos: string | undefined): string {
  if (!pos) {
    return "";
  }
  return pos
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[，。：；（）()[\]{}]/g, "");
}

function extractPageToken(pos: string | undefined): string {
  if (!pos) {
    return "";
  }
  const pageMatch = pos.match(/(?:p\.?|page|第)\s*([0-9ivxlcdm]+)/i);
  if (pageMatch) {
    return pageMatch[1].toLowerCase();
  }
  return normalizePositionForCompare(pos);
}

function isWithinTimestampWindow(
  a: number | undefined,
  b: number | undefined,
): boolean {
  if (typeof a !== "number" || typeof b !== "number") {
    return false;
  }
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) {
    return false;
  }
  return Math.abs(a - b) <= TIMESTAMP_WINDOW_MS;
}

function samePage(candidate: NoteSyncCandidate, remote: XMNoteNote): boolean {
  const candPage =
    candidate.pageLabel.trim().toLowerCase() ||
    extractPageToken(candidate.displayPosition);
  const remPage = extractPageToken(remote.position);
  return candPage.length > 0 && remPage.length > 0 && candPage === remPage;
}

function positionMatches(
  candidate: NoteSyncCandidate,
  remote: XMNoteNote,
): boolean {
  const remPos = normalizePositionForCompare(remote.position);
  if (!remPos) {
    return !normalizePositionForCompare(candidate.displayPosition);
  }
  const candFingerprint = normalizePositionForCompare(
    candidate.positionFingerprint,
  );
  const candDisplay = normalizePositionForCompare(candidate.displayPosition);
  if (candFingerprint && remPos === candFingerprint) {
    return true;
  }
  if (candDisplay && remPos === candDisplay) {
    return true;
  }
  return false;
}

function computeBestTextSimilarity(
  candidate: NoteSyncCandidate,
  remote: XMNoteNote,
): number {
  const candCombined = `${candidate.content} ${candidate.idea}`.trim();
  const remCombined = `${remote.content ?? ""} ${remote.idea ?? ""}`.trim();
  const contentSim =
    candidate.content && remote.content
      ? diceBigramSimilarity(candidate.content, remote.content)
      : 0;
  const ideaSim =
    candidate.idea && remote.idea
      ? diceBigramSimilarity(candidate.idea, remote.idea)
      : 0;
  const combinedSim = diceBigramSimilarity(candCombined, remCombined);
  return Math.max(contentSim, ideaSim, combinedSim);
}

/**
 * Zero-body-pollution 3-layer deduplication for text notes plus visual image/ink dedup.
 * Uses Zotero `dateAdded` epoch ms (`createdTime`) without injecting hidden watermarks.
 */
export function classifyNoteCandidate(
  candidate: NoteSyncCandidate,
  remoteNotes: XMNoteNote[],
): NoteSyncAction {
  if (candidate.isVisual) {
    const matchedVisual = remoteNotes.find((remote) => {
      if (
        isWithinTimestampWindow(candidate.createdTime, remote.createdTime) &&
        positionMatches(candidate, remote)
      ) {
        return true;
      }
      if (
        (remote.createdTime === undefined || remote.createdTime <= 0) &&
        positionMatches(candidate, remote) &&
        typeof remote.content === "string" &&
        remote.content.includes(PLACEHOLDER_MARKER)
      ) {
        return true;
      }
      return false;
    });

    if (matchedVisual) {
      if (candidate.imagePayload && isOwnPlaceholderNote(matchedVisual)) {
        return {
          kind: "backfill-image",
          candidate,
          targetNoteId: matchedVisual.id,
          remoteNote: matchedVisual,
        };
      }
      return {
        kind: "skip-duplicate",
        candidate,
        matchedNoteId: matchedVisual.id,
        layer: "visual",
        reason: "matched existing visual note by timestamp window and position",
      };
    }

    if (candidate.imagePayload) {
      return { kind: "create", candidate };
    }
    return {
      kind: "create-placeholder",
      candidate,
      reason: candidate.pendingImageReason ?? "pending local cache image",
    };
  }

  const candContent = normalizeCompactText(candidate.content);
  const candIdea = normalizeCompactText(candidate.idea);

  // Layer 1: exact normalized text dedup
  for (const remote of remoteNotes) {
    const remContent = normalizeCompactText(remote.content);
    const remIdea = normalizeCompactText(remote.idea);
    if (candContent && remContent && candContent === remContent) {
      if (!candIdea || !remIdea || candIdea === remIdea) {
        return {
          kind: "skip-duplicate",
          candidate,
          matchedNoteId: remote.id,
          layer: "exact",
          reason: "exact normalized content match",
        };
      }
      if (candContent.length >= 10) {
        return {
          kind: "skip-duplicate",
          candidate,
          matchedNoteId: remote.id,
          layer: "exact",
          reason: "exact normalized content match (>=10 chars)",
        };
      }
    }
    if (!candContent && candIdea && candIdea === remIdea) {
      return {
        kind: "skip-duplicate",
        candidate,
        matchedNoteId: remote.id,
        layer: "exact",
        reason: "exact normalized idea match",
      };
    }
  }

  // Layer 2: cross-device timestamp window (<= 2000ms) + (same page OR similarity >= 0.6)
  for (const remote of remoteNotes) {
    if (!isWithinTimestampWindow(candidate.createdTime, remote.createdTime)) {
      continue;
    }
    if (
      samePage(candidate, remote) ||
      computeBestTextSimilarity(candidate, remote) >=
        LAYER2_SIMILARITY_THRESHOLD
    ) {
      return {
        kind: "skip-duplicate",
        candidate,
        matchedNoteId: remote.id,
        layer: "time-window",
        reason: "matched within 2000ms timestamp window",
      };
    }
  }

  // Layer 3: physical-book OCR bigram guard (non-placeholder, length >= 15, Dice >= 0.88)
  if (
    !candidate.isPlaceholder &&
    candContent.length >= OCR_MIN_CONTENT_LENGTH
  ) {
    for (const remote of remoteNotes) {
      if (isOwnPlaceholderNote(remote)) {
        continue;
      }
      const remContent = normalizeCompactText(remote.content);
      if (remContent.length < OCR_MIN_CONTENT_LENGTH) {
        continue;
      }
      const sim = diceBigramSimilarity(candContent, remContent);
      if (sim >= OCR_BIGRAM_THRESHOLD) {
        return {
          kind: "skip-duplicate",
          candidate,
          matchedNoteId: remote.id,
          layer: "ocr-bigram",
          reason: `Dice bigram similarity ${sim.toFixed(3)} >= ${OCR_BIGRAM_THRESHOLD}`,
        };
      }
    }
  }

  return { kind: "create", candidate };
}
