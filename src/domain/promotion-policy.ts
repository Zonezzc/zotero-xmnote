import { bookHasGroupId, extractBookGroups } from "./book-groups";
import type { BookMatchResult } from "./book-matcher";
import { formatIsbnForApi } from "./isbn";
import type {
  BookPlanActionKind,
  ServerSnapshot,
  XMNoteBook,
  XMNoteCreateBookRequest,
  XMNotePatchBookRequest,
  XMNotePluginPrefs,
  XMNoteReadStatus,
  ZoteroBookRecord,
} from "./models";

export interface BookActionDecision {
  action: BookPlanActionKind;
  matchTier?: 1 | 2;
  remoteBook?: XMNoteBook;
  ambiguousCandidates?: XMNoteBook[];
  reason: string;
  createPayload?: XMNoteCreateBookRequest;
  patchPayload?: XMNotePatchBookRequest;
  moveToGroup?: {
    targetGroupId: number;
    sourceGroupId?: number;
  };
}

function normalizeLabel(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) {
    return true;
  }
  if (typeof value === "string") {
    return value.trim().length === 0;
  }
  if (typeof value === "number") {
    return Number.isNaN(value) || value === 0;
  }
  return false;
}

interface BookGroupEntry {
  id?: number;
  names: string[];
}

function toPositiveGroupId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function resolveBookGroupEntries(
  book: XMNoteBook,
  snapshot: ServerSnapshot,
): BookGroupEntry[] {
  const groupNameById = new Map<number, string>();
  for (const group of snapshot.groups) {
    const normalized = normalizeLabel(group.name);
    if (normalized) {
      groupNameById.set(group.id, normalized);
    }
  }

  const entries: BookGroupEntry[] = [];
  for (const ref of extractBookGroups(book)) {
    const names: string[] = [];
    const refName = normalizeLabel(ref.name);
    if (refName) {
      names.push(refName);
    }
    const snapshotName = groupNameById.get(ref.id);
    if (snapshotName && !names.includes(snapshotName)) {
      names.push(snapshotName);
    }
    entries.push({ id: ref.id, names });
  }

  const scalarName = normalizeLabel(book.groupName);
  if (
    scalarName &&
    !entries.some((entry) => entry.names.includes(scalarName))
  ) {
    entries.push({
      id: toPositiveGroupId(book.groupId),
      names: [scalarName],
    });
  }

  return entries;
}

export function resolveGroupName(
  book: XMNoteBook,
  snapshot: ServerSnapshot,
): string | undefined {
  if (book.groupName && book.groupName.trim()) {
    return book.groupName;
  }
  for (const group of extractBookGroups(book)) {
    if (group.name && group.name.trim()) {
      return group.name;
    }
    const found = snapshot.groups.find((g) => g.id === group.id)?.name;
    if (found && found.trim()) {
      return found;
    }
  }
  return undefined;
}

export function resolveSourceName(
  book: XMNoteBook,
  snapshot: ServerSnapshot,
): string | undefined {
  if (book.sourceName && book.sourceName.trim()) {
    return book.sourceName;
  }
  if (book.sourceId !== undefined) {
    return snapshot.sources.find((source) => source.id === book.sourceId)?.name;
  }
  return undefined;
}

export function resolveDefaultGroupId(
  snapshot: ServerSnapshot,
  prefs: XMNotePluginPrefs,
): number | undefined {
  if (prefs.defaultGroupId > 0) {
    const exists = snapshot.groups.some((g) => g.id === prefs.defaultGroupId);
    if (exists) {
      return prefs.defaultGroupId;
    }
  }
  const desiredName = normalizeLabel(prefs.defaultGroupName);
  if (desiredName) {
    const found = snapshot.groups.find(
      (g) => normalizeLabel(g.name) === desiredName,
    );
    if (found) {
      return found.id;
    }
  }
  return undefined;
}

export function resolveDefaultSourceId(
  snapshot: ServerSnapshot,
  prefs: XMNotePluginPrefs,
): number | undefined {
  if (prefs.defaultSourceId > 0) {
    const exists = snapshot.sources.some((s) => s.id === prefs.defaultSourceId);
    if (exists) {
      return prefs.defaultSourceId;
    }
  }
  const desiredName = normalizeLabel(prefs.defaultSourceName);
  if (desiredName) {
    const found = snapshot.sources.find(
      (s) => normalizeLabel(s.name) === desiredName,
    );
    if (found) {
      return found.id;
    }
  }
  return undefined;
}

export function resolveMappedGroupId(
  zoteroBook: ZoteroBookRecord,
  snapshot: ServerSnapshot,
  prefs: XMNotePluginPrefs,
): number | undefined {
  // Explicit collection -> group ID mapping ONLY; never guess collections[0].
  const entries = Object.entries(prefs.collectionGroupMap);
  if (entries.length > 0 && zoteroBook.collections.length > 0) {
    const collectionSet = new Set(
      zoteroBook.collections.map((c) => normalizeLabel(c)),
    );
    for (const [collectionName, groupId] of entries) {
      if (
        groupId > 0 &&
        collectionSet.has(normalizeLabel(collectionName)) &&
        snapshot.groups.some((g) => g.id === groupId)
      ) {
        return groupId;
      }
    }
  }
  return resolveDefaultGroupId(snapshot, prefs);
}

/**
 * Monotonic read-status promotion: only promote undefined/1 (wantRead) -> 2 (startReading).
 * NEVER downgrade 3 (readDone), 4 (abandon), or 5 (onHold).
 */
export function computeMonotonicReadStatus(
  current: XMNoteReadStatus | undefined,
): XMNoteReadStatus | undefined {
  if (current === undefined || current === 1) {
    return 2;
  }
  return undefined;
}

function buildEmptyFieldPatch(
  remote: XMNoteBook,
  zoteroBook: ZoteroBookRecord,
): XMNotePatchBookRequest {
  const patch: XMNotePatchBookRequest = {};
  const author = zoteroBook.authors.join(", ").trim();
  const translator = zoteroBook.translators.join(", ").trim();
  const isbn = formatIsbnForApi(zoteroBook.isbn);
  const press = zoteroBook.publisher.trim();
  const pubDate = zoteroBook.pubDate.trim();
  const summary = zoteroBook.summary.trim();

  if (isEmptyValue(remote.author) && author) {
    patch.author = author;
  }
  if (isEmptyValue(remote.translator) && translator) {
    patch.translator = translator;
  }
  if (isEmptyValue(remote.isbn) && isbn) {
    patch.isbn = isbn;
  }
  if (isEmptyValue(remote.press) && press) {
    patch.press = press;
  }
  if (isEmptyValue(remote.pubDate) && pubDate) {
    patch.pubDate = pubDate;
  }
  if (isEmptyValue(remote.summary) && summary) {
    patch.summary = summary;
  }
  if (
    isEmptyValue(remote.totalPagination) &&
    zoteroBook.numPages !== null &&
    zoteroBook.numPages > 0
  ) {
    patch.totalPagination = zoteroBook.numPages;
    if (remote.positionUnit === undefined) {
      patch.positionUnit = 2;
    }
  }
  return patch;
}

export function resolveBookAction(input: {
  zoteroBook: ZoteroBookRecord;
  match: BookMatchResult;
  snapshot: ServerSnapshot;
  prefs: XMNotePluginPrefs;
  nowMs?: number;
}): BookActionDecision {
  const { zoteroBook, match, snapshot, prefs } = input;
  const nowMs = input.nowMs ?? Date.now();

  if (match.status === "ambiguous") {
    return {
      action: "ambiguous",
      ambiguousCandidates: match.candidates,
      reason: match.reason,
    };
  }

  const defaultSourceId = resolveDefaultSourceId(snapshot, prefs);
  const targetReadingGroupId = resolveDefaultGroupId(snapshot, prefs);

  if (match.status === "matched") {
    const remote = match.book;
    const bookGroupEntries = resolveBookGroupEntries(remote, snapshot);
    const sourceNameNorm = normalizeLabel(resolveSourceName(remote, snapshot));

    const protectedGroupSet = new Set(
      prefs.protectedPhysicalGroupNames.map((n) => normalizeLabel(n)),
    );
    const isProtectedPhysical = bookGroupEntries.some((entry) =>
      entry.names.some((name) => protectedGroupSet.has(name)),
    );
    if (isProtectedPhysical) {
      return {
        action: "append-physical",
        matchTier: match.tier,
        remoteBook: remote,
        reason:
          "matched protected physical library book; preserve group, Paper type, and source",
      };
    }

    const wishlistGroupSet = new Set(
      prefs.wishlistGroupNames.map((n) => normalizeLabel(n)),
    );
    const wishlistSourceSet = new Set(
      prefs.wishlistSourceNames.map((n) => normalizeLabel(n)),
    );
    const matchedWishlistGroup = bookGroupEntries.find((entry) =>
      entry.names.some((name) => wishlistGroupSet.has(name)),
    );
    const isWishlist =
      Boolean(matchedWishlistGroup) ||
      (Boolean(sourceNameNorm) && wishlistSourceSet.has(sourceNameNorm));

    if (isWishlist) {
      const patch = buildEmptyFieldPatch(remote, zoteroBook);
      patch.type = 1;
      if (defaultSourceId !== undefined) {
        patch.sourceId = defaultSourceId;
      }
      const nextStatus = computeMonotonicReadStatus(remote.readStatus);
      if (nextStatus !== undefined) {
        patch.readStatus = nextStatus;
        patch.readStatusChangedTime = nowMs;
      }

      const alreadyInTargetGroup =
        targetReadingGroupId !== undefined &&
        bookHasGroupId(remote, targetReadingGroupId);
      let moveToGroup:
        | { targetGroupId: number; sourceGroupId?: number }
        | undefined;
      if (targetReadingGroupId !== undefined && !alreadyInTargetGroup) {
        const sourceGroupId =
          matchedWishlistGroup?.id ??
          toPositiveGroupId(remote.groupId) ??
          extractBookGroups(remote)[0]?.id;
        moveToGroup =
          sourceGroupId !== undefined
            ? { targetGroupId: targetReadingGroupId, sourceGroupId }
            : { targetGroupId: targetReadingGroupId };
      }

      return {
        action: "promote-wishlist",
        matchTier: match.tier,
        remoteBook: remote,
        patchPayload: patch,
        moveToGroup,
        reason: "matched wishlist book; promote to Ebook and fill empty fields",
      };
    }

    return {
      action: "append-existing",
      matchTier: match.tier,
      remoteBook: remote,
      reason: match.reason,
    };
  }

  // Unmatched: create a new Ebook using explicit dynamic mapping
  const groupId = resolveMappedGroupId(zoteroBook, snapshot, prefs);
  const author = zoteroBook.authors.join(", ").trim();
  const translator = zoteroBook.translators.join(", ").trim();
  const isbn = formatIsbnForApi(zoteroBook.isbn);
  const press = zoteroBook.publisher.trim();
  const pubDate = zoteroBook.pubDate.trim();
  const summary = zoteroBook.summary.trim();

  const createPayload: XMNoteCreateBookRequest = {
    name: zoteroBook.title.trim() || "Untitled",
    type: 1,
    readStatus: 2,
    readStatusChangedTime: nowMs,
  };
  if (author) createPayload.author = author;
  if (translator) createPayload.translator = translator;
  if (isbn) createPayload.isbn = isbn;
  if (press) createPayload.press = press;
  if (pubDate) createPayload.pubDate = pubDate;
  if (summary) createPayload.summary = summary;
  if (groupId !== undefined) createPayload.groupId = groupId;
  if (defaultSourceId !== undefined) createPayload.sourceId = defaultSourceId;
  if (zoteroBook.numPages !== null && zoteroBook.numPages > 0) {
    createPayload.totalPagination = zoteroBook.numPages;
    createPayload.positionUnit = 2;
  }

  return {
    action: "create-book",
    createPayload,
    reason: "no remote match found; create new Ebook",
  };
}
