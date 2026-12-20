import { isVisualAnnotationType } from "../domain/image-policy";
import type {
  ZoteroAnnotationRecord,
  ZoteroAnnotationType,
  ZoteroAttachmentFormat,
  ZoteroAttachmentRecord,
  ZoteroBookRecord,
  ZoteroItemNoteRecord,
} from "../domain/models";

const SUPPORTED_ANNOTATION_TYPES = new Set<ZoteroAnnotationType>([
  "highlight",
  "underline",
  "note",
  "text",
  "image",
  "ink",
]);

export interface ParsedAnnotationPosition {
  displayPosition: string;
  positionFingerprint: string;
}

/**
 * Normalizes PDF rect coordinates and EPUB CFI selectors into separate
 * display text vs dedup fingerprint so raw epubcfi strings never pollute notes.
 */
export function parseAnnotationPosition(input: {
  format: ZoteroAttachmentFormat;
  pageLabel: string;
  rawPositionJson?: string;
}): ParsedAnnotationPosition {
  const pageLabel = input.pageLabel.trim();
  const displayPosition = pageLabel ? `p.${pageLabel}` : "";

  if (!input.rawPositionJson || !input.rawPositionJson.trim()) {
    return {
      displayPosition,
      positionFingerprint: displayPosition,
    };
  }

  try {
    const parsed = JSON.parse(input.rawPositionJson) as Record<string, unknown>;
    if (input.format === "epub") {
      const cfi =
        typeof parsed.cfi === "string"
          ? parsed.cfi
          : typeof parsed.selector === "object" &&
              parsed.selector !== null &&
              typeof (parsed.selector as Record<string, unknown>).value ===
                "string"
            ? String((parsed.selector as Record<string, unknown>).value)
            : typeof parsed.value === "string"
              ? parsed.value
              : "";
      const fingerprint = cfi
        ? `epubcfi:${cfi.trim()}`
        : displayPosition || `epub:${JSON.stringify(parsed)}`;
      return {
        // Never leak raw epubcfi strings into visible XMNote note text/position
        displayPosition,
        positionFingerprint: fingerprint,
      };
    }

    // PDF annotation position: pageIndex + rects rounded for cross-device stability
    const pageIndex =
      typeof parsed.pageIndex === "number" ? parsed.pageIndex : "";
    const rects = Array.isArray(parsed.rects) ? parsed.rects : [];
    const roundedRects = rects
      .map((rect) =>
        Array.isArray(rect)
          ? rect
              .filter((v): v is number => typeof v === "number")
              .map((v) => Math.round(v))
              .join(",")
          : "",
      )
      .filter(Boolean)
      .join(";");
    const fingerprint = roundedRects
      ? `pdf:${pageIndex}:${roundedRects}`
      : pageIndex !== ""
        ? `pdf:${pageIndex}`
        : displayPosition;
    return {
      displayPosition,
      positionFingerprint: fingerprint,
    };
  } catch {
    const raw = input.rawPositionJson.trim();
    if (raw.toLowerCase().includes("epubcfi")) {
      return {
        displayPosition,
        positionFingerprint: `epubcfi:${raw}`,
      };
    }
    return {
      displayPosition,
      positionFingerprint: displayPosition || raw,
    };
  }
}

export function stripHtmlToPlainText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseDateAddedMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const iso = raw.includes("T") ? raw : raw.replace(" ", "T") + "Z";
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
    const fallback = Date.parse(raw);
    if (Number.isFinite(fallback)) {
      return fallback;
    }
  }
  return 0;
}

function parsePositiveNumPages(raw: unknown): number | null {
  if (typeof raw !== "string" && typeof raw !== "number") {
    return null;
  }
  const match = String(raw).match(/\d+/);
  if (!match) {
    return null;
  }
  const num = Number.parseInt(match[0], 10);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function formatCreatorName(creator: {
  name?: string;
  firstName?: string;
  lastName?: string;
}): string {
  if (creator.name && creator.name.trim()) {
    return creator.name.trim();
  }
  const first = (creator.firstName ?? "").trim();
  const last = (creator.lastName ?? "").trim();
  if (!first) return last;
  if (!last) return first;
  const hasCjk = /[\u4e00-\u9fff]/.test(first + last);
  return hasCjk ? `${last}${first}` : `${first} ${last}`;
}

function safeGetField(item: Zotero.Item, field: string): string {
  try {
    const val = item.getField(field);
    return typeof val === "string" ? val.trim() : String(val ?? "").trim();
  } catch {
    return "";
  }
}

function getTagNames(item: Zotero.Item): string[] {
  try {
    return item
      .getTags()
      .map((t) => t.tag.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function getCollectionNames(item: Zotero.Item): string[] {
  try {
    const ids = item.getCollections();
    const names: string[] = [];
    for (const id of ids) {
      const col = Zotero.Collections.get(id);
      if (col && typeof col.name === "string" && col.name.trim()) {
        names.push(col.name.trim());
      }
    }
    return names;
  } catch {
    return [];
  }
}

function readAnnotationRecord(
  annot: Zotero.Item,
  attachment: Zotero.Item,
  format: ZoteroAttachmentFormat,
): ZoteroAnnotationRecord | null {
  if (annot.deleted) {
    return null;
  }
  const rawType = String(annot.annotationType ?? "").toLowerCase();
  if (!SUPPORTED_ANNOTATION_TYPES.has(rawType as ZoteroAnnotationType)) {
    return null;
  }
  const type = rawType as ZoteroAnnotationType;
  const pageLabel = String(annot.annotationPageLabel ?? "").trim();
  const rawPositionJson =
    typeof annot.annotationPosition === "string"
      ? annot.annotationPosition
      : annot.annotationPosition
        ? JSON.stringify(annot.annotationPosition)
        : undefined;
  const { displayPosition, positionFingerprint } = parseAnnotationPosition({
    format,
    pageLabel,
    rawPositionJson,
  });

  const text = String(annot.annotationText ?? "").trim();
  const comment = String(annot.annotationComment ?? "").trim();
  if (!isVisualAnnotationType(type) && !text && !comment) {
    return null;
  }

  return {
    id: annot.id,
    key: annot.key,
    attachmentId: attachment.id,
    attachmentKey: attachment.key,
    attachmentFormat: format,
    type,
    text,
    comment,
    pageLabel,
    displayPosition,
    positionFingerprint,
    dateAddedMs: parseDateAddedMs(annot.dateAdded),
    tags: getTagNames(annot),
    color:
      typeof annot.annotationColor === "string"
        ? annot.annotationColor
        : undefined,
    rawAnnotation: annot,
    rawAttachment: attachment,
  };
}

/**
 * Pure SQLite reader for Zotero bibliographic items, attachments, annotations, and notes.
 * NEVER triggers WebDAV downloads or remote file access during scans.
 */
export async function readZoteroBooksByIds(
  itemIds: number[],
): Promise<ZoteroBookRecord[]> {
  if (itemIds.length === 0) {
    return [];
  }
  const items = await Zotero.Items.getAsync(itemIds);
  const records: ZoteroBookRecord[] = [];

  for (const item of items) {
    if (!item || item.deleted || !item.isRegularItem()) {
      continue;
    }
    const creators = item.getCreators();
    const authors: string[] = [];
    const translators: string[] = [];
    for (const creator of creators) {
      const formatted = formatCreatorName(creator);
      if (!formatted) {
        continue;
      }
      const role = Zotero.CreatorTypes.getName(creator.creatorTypeID);
      if (role === "translator") {
        translators.push(formatted);
      } else if (role === "author" || role === "editor") {
        authors.push(formatted);
      }
    }

    const attachmentIds = item.getAttachments();
    const attachments: ZoteroAttachmentRecord[] = [];
    if (attachmentIds.length > 0) {
      const attachmentItems = await Zotero.Items.getAsync(attachmentIds);
      for (const att of attachmentItems) {
        if (!att || att.deleted || !att.isAttachment()) {
          continue;
        }
        const isPdf =
          typeof att.isPDFAttachment === "function" && att.isPDFAttachment();
        const isEpub =
          typeof att.isEPUBAttachment === "function" && att.isEPUBAttachment();
        if (!isPdf && !isEpub) {
          continue;
        }
        const format: ZoteroAttachmentFormat = isEpub ? "epub" : "pdf";
        const annotItems = att.getAnnotations();
        const annotations: ZoteroAnnotationRecord[] = [];
        for (const annot of annotItems) {
          const parsed = readAnnotationRecord(annot, att, format);
          if (parsed) {
            annotations.push(parsed);
          }
        }
        attachments.push({
          id: att.id,
          key: att.key,
          format,
          annotations,
          rawAttachment: att,
        });
      }
    }

    const noteIds = item.getNotes();
    const notes: ZoteroItemNoteRecord[] = [];
    if (noteIds.length > 0) {
      const noteItems = await Zotero.Items.getAsync(noteIds);
      for (const note of noteItems) {
        if (!note || note.deleted || !note.isNote()) {
          continue;
        }
        const text = stripHtmlToPlainText(note.getNote());
        if (!text) {
          continue;
        }
        notes.push({
          id: note.id,
          key: note.key,
          text,
          dateAddedMs: parseDateAddedMs(note.dateAdded),
          tags: getTagNames(note),
        });
      }
    }

    records.push({
      id: item.id,
      key: item.key,
      title: safeGetField(item, "title"),
      authors,
      translators,
      isbn: safeGetField(item, "ISBN"),
      publisher: safeGetField(item, "publisher"),
      pubDate: safeGetField(item, "date"),
      summary: safeGetField(item, "abstractNote"),
      numPages: parsePositiveNumPages(safeGetField(item, "numPages")),
      collections: getCollectionNames(item),
      tags: getTagNames(item),
      attachments,
      notes,
    });
  }

  return records;
}

export async function readZoteroBooksByKeys(
  libraryID: number,
  itemKeys: string[],
): Promise<ZoteroBookRecord[]> {
  const uniqueKeys = Array.from(new Set(itemKeys.map((k) => k.trim()))).filter(
    Boolean,
  );
  const itemIds: number[] = [];
  for (const key of uniqueKeys) {
    const id = Zotero.Items.getIDFromLibraryAndKey(libraryID, key);
    if (typeof id === "number" && id > 0) {
      itemIds.push(id);
    }
  }
  return readZoteroBooksByIds(itemIds);
}
