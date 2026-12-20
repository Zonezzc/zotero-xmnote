import { BusinessCodeError, ValidationError } from "../domain/errors";
import { MAX_IMAGE_BYTES, validateImagePayload } from "../domain/image-policy";
import type { ImageBinaryPayload } from "../domain/models";
import type { RedactedLogger } from "./redacted-logger";
import type { XMNoteClient } from "./xmnote-client";

export type ImageDownscaleHook = (
  bytes: Uint8Array,
  mimeType: string,
  maxBytes: number,
) => Promise<{ bytes: Uint8Array; mimeType: string }>;

export type TransactionalUploadResult<T> =
  | {
      status: "committed";
      value: T;
      imageUrls: string[];
      uploadedTicketIds: string[];
    }
  | {
      status: "quota-circuit-broken";
      error: BusinessCodeError;
    };

/**
 * Batch-scoped transactional 4-step image uploader:
 * 1. Reserve upload tickets.
 * 2. Upload image files (RFC 7578 multipart Uint8Array with file + ticketId).
 * 3. Commit note referencing imageUrls + uploadedTicketIds.
 * 4. In finally, release ALL failed or unconsumed tickets.
 * Immediately circuit-breaks remaining uploads in this batch on code 40007.
 */
export class TransactionalImageUploader {
  private readonly client: XMNoteClient;
  private readonly logger: RedactedLogger;
  private readonly downscaleImage?: ImageDownscaleHook;
  private readonly maxBytes: number;
  private circuitBroken = false;
  private circuitBreakError: BusinessCodeError | null = null;

  constructor(options: {
    client: XMNoteClient;
    logger: RedactedLogger;
    downscaleImage?: ImageDownscaleHook;
    maxBytes?: number;
  }) {
    this.client = options.client;
    this.logger = options.logger;
    this.downscaleImage = options.downscaleImage;
    this.maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  }

  public isCircuitBroken(): boolean {
    return this.circuitBroken;
  }

  public getCircuitBreakError(): BusinessCodeError | null {
    return this.circuitBreakError;
  }

  public async uploadAndCommit<T>(
    images: ImageBinaryPayload[],
    commit: (imageUrls: string[], uploadedTicketIds: string[]) => Promise<T>,
  ): Promise<TransactionalUploadResult<T>> {
    if (this.circuitBroken && this.circuitBreakError) {
      return {
        status: "quota-circuit-broken",
        error: this.circuitBreakError,
      };
    }

    const prepared: ImageBinaryPayload[] = [];
    for (const img of images) {
      const check = validateImagePayload(
        img.mimeType,
        img.bytes.byteLength,
        this.maxBytes,
      );
      if (check.valid) {
        prepared.push(img);
        continue;
      }
      if (check.needsDownscale && this.downscaleImage) {
        const downscaled = await this.downscaleImage(
          img.bytes,
          img.mimeType,
          this.maxBytes,
        );
        const recheck = validateImagePayload(
          downscaled.mimeType,
          downscaled.bytes.byteLength,
          this.maxBytes,
        );
        if (!recheck.valid) {
          throw new ValidationError(
            recheck.reason ?? "Image remains invalid after downscaling",
          );
        }
        prepared.push({
          ...img,
          bytes: downscaled.bytes,
          mimeType: downscaled.mimeType,
        });
        continue;
      }
      throw new ValidationError(check.reason ?? "Invalid image payload");
    }

    let reservedTicketIds: string[] = [];
    const committedTicketIds = new Set<string>();
    const uploadedUrls: string[] = [];
    const uploadedTicketIds: string[] = [];

    try {
      const tickets = await this.client.reserveUploadTickets(prepared.length);
      reservedTicketIds = tickets.map((t) => t.ticketId);

      for (let i = 0; i < prepared.length; i++) {
        const img = prepared[i];
        const ticketId = reservedTicketIds[i];
        const uploaded = await this.client.uploadNoteImage(
          ticketId,
          img.bytes,
          img.mimeType,
          img.filename,
        );
        uploadedUrls.push(uploaded.url);
        uploadedTicketIds.push(ticketId);
      }

      const value = await commit(uploadedUrls, uploadedTicketIds);
      for (const ticketId of uploadedTicketIds) {
        committedTicketIds.add(ticketId);
      }
      return {
        status: "committed",
        value,
        imageUrls: uploadedUrls,
        uploadedTicketIds,
      };
    } catch (error) {
      if (error instanceof BusinessCodeError && error.isImageQuotaExceeded()) {
        this.circuitBroken = true;
        this.circuitBreakError = error;
        this.logger.warn(
          "XMNote returned 40007; circuit-breaking image uploads for current batch",
          error,
        );
        return {
          status: "quota-circuit-broken",
          error,
        };
      }
      throw error;
    } finally {
      const unusedOrFailed = reservedTicketIds.filter(
        (id) => !committedTicketIds.has(id),
      );
      if (unusedOrFailed.length > 0) {
        try {
          await this.client.releaseUploadTickets(unusedOrFailed);
          this.logger.info("Released unused/failed upload tickets", {
            count: unusedOrFailed.length,
          });
        } catch (releaseError) {
          this.logger.warn("Failed to release upload tickets", {
            count: unusedOrFailed.length,
            error: releaseError,
          });
        }
      }
    }
  }
}
