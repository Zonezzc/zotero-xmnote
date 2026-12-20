import type {
  ImageBinaryPayload,
  SyncMode,
  XMNoteNote,
  ZoteroAnnotationRecord,
} from "./models";

export const PLACEHOLDER_MARKER = "待本机缓存附图";
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB

export function isVisualAnnotationType(type: string): boolean {
  return type === "image" || type === "ink";
}

export function formatPendingImagePlaceholder(
  annotation: Pick<ZoteroAnnotationRecord, "type" | "pageLabel">,
): string {
  const pagePart = annotation.pageLabel.trim()
    ? `第 ${annotation.pageLabel.trim()} 页`
    : "未知页码";
  const kindPart = annotation.type === "ink" ? "墨迹标注" : "图片标注";
  return `[${kindPart} · ${pagePart}] ${PLACEHOLDER_MARKER}`;
}

export function extractRemoteImageUrls(note: XMNoteNote): string[] {
  const urls: string[] = [];
  if (Array.isArray(note.imageUrls)) {
    for (const url of note.imageUrls) {
      if (typeof url === "string" && url.trim().length > 0) {
        urls.push(url.trim());
      }
    }
  }
  if (Array.isArray(note.images)) {
    for (const item of note.images) {
      if (typeof item === "string" && item.trim().length > 0) {
        urls.push(item.trim());
      } else if (
        typeof item === "object" &&
        item !== null &&
        typeof item.url === "string" &&
        item.url.trim()
      ) {
        urls.push(item.url.trim());
      }
    }
  }
  return urls;
}

/**
 * Strips the pending-image placeholder marker from note content after an image
 * has been attached, while preserving any surrounding label or user text.
 */
export function stripPendingImageMarker(
  content: string | undefined,
): string | undefined {
  if (typeof content !== "string") {
    return content;
  }
  const cleaned = content
    .replaceAll(PLACEHOLDER_MARKER, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || undefined;
}

/**
 * Only notes created by this plugin with the placeholder marker AND zero remote images
 * qualify for controlled targeted image backfill via GET-then-PUT.
 */
export function isOwnPlaceholderNote(note: XMNoteNote): boolean {
  const content = typeof note.content === "string" ? note.content : "";
  if (!content.includes(PLACEHOLDER_MARKER)) {
    return false;
  }
  return extractRemoteImageUrls(note).length === 0;
}

export interface ImageValidationResult {
  valid: boolean;
  needsDownscale: boolean;
  reason?: string;
}

export function validateImagePayload(
  mimeType: string,
  byteLength: number,
  maxBytes: number = MAX_IMAGE_BYTES,
): ImageValidationResult {
  const normalizedMime = mimeType.trim().toLowerCase();
  if (!normalizedMime.startsWith("image/")) {
    return {
      valid: false,
      needsDownscale: false,
      reason: `Unsupported image MIME type: ${mimeType || "empty"}`,
    };
  }
  if (byteLength <= 0) {
    return {
      valid: false,
      needsDownscale: false,
      reason: "Image payload is empty",
    };
  }
  if (byteLength > maxBytes) {
    return {
      valid: false,
      needsDownscale: true,
      reason: `Image size ${byteLength} exceeds ${maxBytes} bytes limit`,
    };
  }
  return { valid: true, needsDownscale: false };
}

export interface ImageSourceProbes {
  checkCache(
    annotation: ZoteroAnnotationRecord,
  ): Promise<{ bytes: Uint8Array; mimeType: string; filename: string } | null>;
  checkLocalAttachment(annotation: ZoteroAnnotationRecord): Promise<boolean>;
  renderAttachmentAnnotations(attachmentId: number): Promise<void>;
  /**
   * Optional explicit single-book manual download probe.
   * NEVER called in batch mode or when allowOnDemandDownload is false.
   */
  downloadSingleBookAttachment?(
    annotation: ZoteroAnnotationRecord,
  ): Promise<boolean>;
}

export type ImageSourceResolution =
  | {
      status: "ready";
      payload: ImageBinaryPayload;
    }
  | {
      status: "pending-image";
      placeholderText: string;
      reason: string;
    };

/**
 * 3-tier image/ink acquisition policy:
 * 1. Pure local cache (Zotero.Annotations.getCacheImagePath + IOUtils.exists).
 * 2. Pure local PDF attachment (attachment.getFilePath + IOUtils.exists) -> serial render -> re-check cache.
 * 3. Optional manual single-book download (permanently disabled in batch mode, default OFF).
 *    Otherwise degrade gracefully to placeholder text note without touching WebDAV.
 */
export async function resolveAnnotationImageSource(input: {
  annotation: ZoteroAnnotationRecord;
  mode: SyncMode;
  allowOnDemandDownload: boolean;
  probes: ImageSourceProbes;
  renderedAttachmentIds: Set<number>;
}): Promise<ImageSourceResolution> {
  const { annotation, mode, allowOnDemandDownload, probes } = input;

  // Tier 1: local cache
  const cached = await probes.checkCache(annotation);
  if (cached) {
    return {
      status: "ready",
      payload: { ...cached, source: "cache" },
    };
  }

  // Tier 2: pure local PDF attachment -> serial offline render -> re-check cache
  const hasLocalFile = await probes.checkLocalAttachment(annotation);
  if (hasLocalFile && annotation.attachmentFormat === "pdf") {
    if (!input.renderedAttachmentIds.has(annotation.attachmentId)) {
      input.renderedAttachmentIds.add(annotation.attachmentId);
      try {
        await probes.renderAttachmentAnnotations(annotation.attachmentId);
      } catch {
        // Corrupt/password-protected PDF: degrade cleanly to Tier 3 placeholder.
      }
    }
    const rendered = await probes.checkCache(annotation);
    if (rendered) {
      return {
        status: "ready",
        payload: { ...rendered, source: "rendered-local" },
      };
    }
  }

  // Explicit single-book manual override ONLY (permanently disabled in batch mode)
  if (
    mode === "single-manual" &&
    allowOnDemandDownload &&
    probes.downloadSingleBookAttachment
  ) {
    const downloaded = await probes.downloadSingleBookAttachment(annotation);
    if (downloaded && annotation.attachmentFormat === "pdf") {
      if (!input.renderedAttachmentIds.has(annotation.attachmentId)) {
        input.renderedAttachmentIds.add(annotation.attachmentId);
        try {
          await probes.renderAttachmentAnnotations(annotation.attachmentId);
        } catch {
          // Degrade cleanly to Tier 3 placeholder if rendering fails.
        }
      }
    }
    if (downloaded) {
      const renderedAfterDownload = await probes.checkCache(annotation);
      if (renderedAfterDownload) {
        return {
          status: "ready",
          payload: { ...renderedAfterDownload, source: "manual-download" },
        };
      }
    }
  }

  // Tier 3: graceful placeholder degradation (zero WebDAV traffic)
  return {
    status: "pending-image",
    placeholderText: formatPendingImagePlaceholder(annotation),
    reason: hasLocalFile
      ? "local attachment present but annotation cache image unavailable"
      : "no local annotation cache or local attachment; skipped WebDAV download",
  };
}
