import type { ImageSourceProbes } from "../domain/image-policy";
import type { ZoteroAnnotationRecord } from "../domain/models";
import type { ImageDownscaleHook } from "../infra/image-uploader";

function inferImageMimeType(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
    return "image/jpeg";
  }
  if (lower.endsWith(".webp")) {
    return "image/webp";
  }
  return "image/png";
}

function getBasename(filePath: string, fallback: string): string {
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1] || fallback;
}

/**
 * Creates Zotero 8+ runtime image probes adhering strictly to the 3-tier anti-WebDAV policy:
 * 1. Check local annotation cache via Zotero.Annotations.hasCacheImage + getCacheImagePath + IOUtils.exists.
 * 2. Check pure local attachment path via synchronous attachment.getFilePath() + IOUtils.exists;
 *    only when present on disk, run serial Zotero.PDFWorker.renderAttachmentAnnotations(attachmentId).
 * 3. Optional explicit single-book manual download probe (permanently unused in batch mode).
 */
export function createZoteroImageProbes(): ImageSourceProbes {
  return {
    async checkCache(annotation: ZoteroAnnotationRecord) {
      const raw = annotation.rawAnnotation as
        | (object & { libraryID: number; key: string })
        | undefined;
      if (!raw) {
        return null;
      }
      try {
        if (typeof Zotero.Annotations?.hasCacheImage === "function") {
          const existsInApi = await Zotero.Annotations.hasCacheImage(raw);
          if (!existsInApi) {
            return null;
          }
        }
        const cachePath = Zotero.Annotations.getCacheImagePath(raw);
        if (!cachePath || !(await IOUtils.exists(cachePath))) {
          return null;
        }
        const bytes = await IOUtils.read(cachePath);
        if (!bytes || bytes.byteLength === 0) {
          return null;
        }
        return {
          bytes,
          mimeType: inferImageMimeType(cachePath),
          filename: getBasename(cachePath, `${annotation.key}.png`),
        };
      } catch {
        return null;
      }
    },

    async checkLocalAttachment(annotation: ZoteroAnnotationRecord) {
      const att = annotation.rawAttachment as Zotero.Item | undefined;
      if (!att || typeof att.getFilePath !== "function") {
        return false;
      }
      try {
        // Pure synchronous local check only — never invokes WebDAV download.
        const localPath = att.getFilePath();
        if (!localPath) {
          return false;
        }
        return await IOUtils.exists(localPath);
      } catch {
        return false;
      }
    },

    async renderAttachmentAnnotations(attachmentId: number) {
      const pdfWorker = Zotero.PDFWorker as
        | { renderAttachmentAnnotations?: (id: number) => Promise<void> }
        | undefined;
      if (typeof pdfWorker?.renderAttachmentAnnotations === "function") {
        try {
          await pdfWorker.renderAttachmentAnnotations(attachmentId);
        } catch {
          // Non-PDF, corrupt, or password-protected PDF: caller degrades to placeholder.
        }
      }
    },

    async downloadSingleBookAttachment(annotation: ZoteroAnnotationRecord) {
      const att = annotation.rawAttachment as Zotero.Item | undefined;
      const syncRunner = (
        Zotero as unknown as {
          Sync?: {
            Runner?: {
              downloadFile?: (item: Zotero.Item) => Promise<void>;
            };
          };
        }
      ).Sync?.Runner;
      if (!att || typeof syncRunner?.downloadFile !== "function") {
        return false;
      }
      try {
        await syncRunner.downloadFile(att);
        const localPath = att.getFilePath();
        return Boolean(localPath && (await IOUtils.exists(localPath)));
      } catch {
        return false;
      }
    },
  };
}

/**
 * Downscales oversized images inside Zotero's runtime using offscreen canvas.
 */
export const downscaleImageInZotero: ImageDownscaleHook = async (
  bytes,
  mimeType,
  maxBytes,
) => {
  const win = Zotero.getMainWindow();
  if (!win || typeof win.createImageBitmap !== "function") {
    throw new Error("Offscreen canvas image downscaling is unavailable");
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mimeType });
  const bitmap = await win.createImageBitmap(blob);
  try {
    let scale = 0.85;
    for (let attempt = 0; attempt < 6; attempt++) {
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = win.document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext(
        "2d",
      ) as unknown as CanvasRenderingContext2D | null;
      if (!ctx) {
        throw new Error("Failed to acquire 2D canvas context");
      }
      ctx.drawImage(bitmap, 0, 0, width, height);
      const encodedBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(
          resolve,
          "image/jpeg",
          Math.max(0.45, 0.85 - attempt * 0.1),
        ),
      );
      if (encodedBlob && encodedBlob.size <= maxBytes) {
        const buf = await encodedBlob.arrayBuffer();
        return {
          bytes: new Uint8Array(buf),
          mimeType: "image/jpeg",
        };
      }
      scale *= 0.75;
    }
    throw new Error(`Unable to compress image below ${maxBytes} bytes`);
  } finally {
    bitmap.close();
  }
};
