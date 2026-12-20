import { BusinessCodeError } from "../domain/errors";
import { isOwnPlaceholderNote } from "../domain/image-policy";
import type { ImageBinaryPayload, XMNoteNote } from "../domain/models";
import type { TransactionalImageUploader } from "../infra/image-uploader";
import type { XMNoteClient } from "../infra/xmnote-client";

export type ImageBackfillResult =
  | { status: "backfilled"; note: XMNoteNote }
  | { status: "skipped-not-placeholder" }
  | { status: "quota-circuit-broken"; error: BusinessCodeError };

/**
 * Safe targeted backfill for a previously created placeholder note:
 * 1. Re-fetches GET /api/v1/notes/{id} to verify it is still our empty placeholder.
 * 2. Reserves ticket, uploads image, and calls controlled PUT preserving user idea/tags/chapterId.
 * 3. Releases unused/failed tickets automatically via TransactionalImageUploader.
 */
export async function executeImageBackfill(input: {
  client: XMNoteClient;
  uploader: TransactionalImageUploader;
  targetNoteId: number;
  imagePayload: ImageBinaryPayload;
}): Promise<ImageBackfillResult> {
  const { client, uploader, targetNoteId, imagePayload } = input;
  if (uploader.isCircuitBroken()) {
    const circuitError =
      uploader.getCircuitBreakError() ??
      new BusinessCodeError(
        40007,
        "image upload circuit-broken for current batch",
        200,
        "",
      );
    return {
      status: "quota-circuit-broken",
      error: circuitError,
    };
  }

  const latest = await client.getNote(targetNoteId);
  if (!isOwnPlaceholderNote(latest)) {
    return { status: "skipped-not-placeholder" };
  }

  const uploadResult = await uploader.uploadAndCommit(
    [imagePayload],
    async (imageUrls, uploadedTicketIds) =>
      client.backfillPlaceholderNote(
        targetNoteId,
        imageUrls,
        uploadedTicketIds,
      ),
  );

  if (uploadResult.status === "quota-circuit-broken") {
    return {
      status: "quota-circuit-broken",
      error: uploadResult.error,
    };
  }

  return {
    status: "backfilled",
    note: uploadResult.value,
  };
}
