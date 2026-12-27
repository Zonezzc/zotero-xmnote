import type { XMNoteBook, XMNoteBookGroupRef } from "./models";

function toPositiveGroupId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function toNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Extracts normalized, deduplicated `{ id, name? }` group refs from both
 * `book.groups[]` (authoritative on real XMNote servers) and legacy scalar
 * `book.groupId` / `book.groupName`.
 */
export function extractBookGroups(book: XMNoteBook): XMNoteBookGroupRef[] {
  const byId = new Map<number, XMNoteBookGroupRef>();
  const result: XMNoteBookGroupRef[] = [];

  if (Array.isArray(book.groups)) {
    for (const entry of book.groups) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const id = toPositiveGroupId((entry as { id?: unknown }).id);
      if (id === undefined) {
        continue;
      }
      const name = toNonEmptyString((entry as { name?: unknown }).name);
      const existing = byId.get(id);
      if (existing) {
        if (!existing.name && name) {
          existing.name = name;
        }
      } else {
        const ref: XMNoteBookGroupRef = name ? { id, name } : { id };
        byId.set(id, ref);
        result.push(ref);
      }
    }
  }

  const scalarGroupId = toPositiveGroupId(book.groupId);
  const scalarGroupName = toNonEmptyString(book.groupName);

  if (scalarGroupId !== undefined) {
    const existing = byId.get(scalarGroupId);
    if (existing) {
      if (!existing.name && scalarGroupName) {
        existing.name = scalarGroupName;
      }
    } else {
      const ref: XMNoteBookGroupRef = scalarGroupName
        ? { id: scalarGroupId, name: scalarGroupName }
        : { id: scalarGroupId };
      byId.set(scalarGroupId, ref);
      result.push(ref);
    }
  }

  return result;
}

/**
 * Normalizes an `XMNoteBook` DTO so `groups`, `groupId`, and `groupName`
 * are consistently populated regardless of whether the server returned
 * `groups[]` with `groupId: null` or scalar `groupId` / `groupName`.
 */
export function normalizeRemoteBook(book: XMNoteBook): XMNoteBook {
  const groups = extractBookGroups(book);
  const scalarGroupId = toPositiveGroupId(book.groupId);
  const scalarGroupName = toNonEmptyString(book.groupName);

  return {
    ...book,
    groups,
    groupId: scalarGroupId ?? groups[0]?.id,
    groupName: scalarGroupName ?? groups[0]?.name,
  };
}

/**
 * Returns true if the remote book belongs to `targetGroupId` via either
 * `groups[]` or scalar `groupId`.
 */
export function bookHasGroupId(
  book: XMNoteBook,
  targetGroupId: number,
): boolean {
  return extractBookGroups(book).some((group) => group.id === targetGroupId);
}
