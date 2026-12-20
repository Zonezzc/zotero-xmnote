import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BusinessCodeError, ValidationError } from "../../src/domain/errors";
import {
  type ImageSourceProbes,
  MAX_IMAGE_BYTES,
  PLACEHOLDER_MARKER,
  resolveAnnotationImageSource,
  validateImagePayload,
} from "../../src/domain/image-policy";
import type { ZoteroAnnotationRecord } from "../../src/domain/models";
import { TransactionalImageUploader } from "../../src/infra/image-uploader";
import { RedactedLogger } from "../../src/infra/redacted-logger";
import type { XMNoteClient } from "../../src/infra/xmnote-client";
import { parseAnnotationPosition } from "../../src/zotero/sqlite-reader";

function makeAnnotation(
  overrides: Partial<ZoteroAnnotationRecord> = {},
): ZoteroAnnotationRecord {
  return {
    id: 1,
    key: "IMGANN01",
    attachmentId: 55,
    attachmentKey: "ATT00055",
    attachmentFormat: "pdf",
    type: "image",
    text: "",
    comment: "附图说明",
    pageLabel: "14",
    displayPosition: "p.14",
    positionFingerprint: "pdf:13:1,2,3,4",
    dateAddedMs: 1700000000000,
    tags: [],
    ...overrides,
  };
}

describe("3-tier image/ink resolution & EPUB CFI isolation", () => {
  it("isolates raw epubcfi into positionFingerprint and keeps displayPosition clean", () => {
    const parsed = parseAnnotationPosition({
      format: "epub",
      pageLabel: "22",
      rawPositionJson: JSON.stringify({
        cfi: "epubcfi(/6/4[chap01]!/4/2/1:0)",
      }),
    });
    assert.equal(parsed.displayPosition, "p.22");
    assert.ok(!parsed.displayPosition.includes("epubcfi"));
    assert.equal(
      parsed.positionFingerprint,
      "epubcfi:epubcfi(/6/4[chap01]!/4/2/1:0)",
    );
  });

  it("Tier 1: returns local cache immediately without checking local file or WebDAV", async () => {
    let checkedLocal = false;
    let downloaded = false;
    const probes: ImageSourceProbes = {
      checkCache: async () => ({
        bytes: new Uint8Array([1, 2, 3]),
        mimeType: "image/png",
        filename: "IMGANN01.png",
      }),
      checkLocalAttachment: async () => {
        checkedLocal = true;
        return false;
      },
      renderAttachmentAnnotations: async () => undefined,
      downloadSingleBookAttachment: async () => {
        downloaded = true;
        return true;
      },
    };
    const res = await resolveAnnotationImageSource({
      annotation: makeAnnotation(),
      mode: "batch",
      allowOnDemandDownload: false,
      probes,
      renderedAttachmentIds: new Set(),
    });
    assert.equal(res.status, "ready");
    assert.equal(res.payload.source, "cache");
    assert.equal(checkedLocal, false);
    assert.equal(downloaded, false);
  });

  it("Tier 2: renders serial local PDF attachment when cache is missing", async () => {
    let cacheCalls = 0;
    const renderedIds: number[] = [];
    const probes: ImageSourceProbes = {
      checkCache: async () => {
        cacheCalls += 1;
        if (cacheCalls === 1) return null;
        return {
          bytes: new Uint8Array([4, 5, 6]),
          mimeType: "image/png",
          filename: "IMGANN01.png",
        };
      },
      checkLocalAttachment: async () => true,
      renderAttachmentAnnotations: async (id) => {
        renderedIds.push(id);
      },
    };
    const res = await resolveAnnotationImageSource({
      annotation: makeAnnotation({ type: "ink" }),
      mode: "batch",
      allowOnDemandDownload: false,
      probes,
      renderedAttachmentIds: new Set(),
    });
    assert.equal(res.status, "ready");
    assert.equal(res.payload.source, "rendered-local");
    assert.deepEqual(renderedIds, [55]);
  });

  it("Tier 3: degrades to placeholder in batch mode and ignores allowOnDemandDownload", async () => {
    let downloadCalled = false;
    const probes: ImageSourceProbes = {
      checkCache: async () => null,
      checkLocalAttachment: async () => false,
      renderAttachmentAnnotations: async () => undefined,
      downloadSingleBookAttachment: async () => {
        downloadCalled = true;
        return true;
      },
    };
    const res = await resolveAnnotationImageSource({
      annotation: makeAnnotation({ type: "ink", pageLabel: "9" }),
      mode: "batch",
      allowOnDemandDownload: true, // MUST be ignored in batch mode
      probes,
      renderedAttachmentIds: new Set(),
    });
    assert.equal(res.status, "pending-image");
    assert.ok(res.placeholderText.includes(PLACEHOLDER_MARKER));
    assert.ok(res.placeholderText.includes("墨迹标注"));
    assert.equal(downloadCalled, false);
  });

  it("permits explicit single-manual download ONLY when toggle is true", async () => {
    let cacheCalls = 0;
    let downloadCalls = 0;
    const probes: ImageSourceProbes = {
      checkCache: async () => {
        cacheCalls += 1;
        if (cacheCalls === 1) return null;
        return {
          bytes: new Uint8Array([9, 9]),
          mimeType: "image/png",
          filename: "IMGANN01.png",
        };
      },
      checkLocalAttachment: async () => false,
      renderAttachmentAnnotations: async () => undefined,
      downloadSingleBookAttachment: async () => {
        downloadCalls += 1;
        return true;
      },
    };
    const res = await resolveAnnotationImageSource({
      annotation: makeAnnotation(),
      mode: "single-manual",
      allowOnDemandDownload: true,
      probes,
      renderedAttachmentIds: new Set(),
    });
    assert.equal(res.status, "ready");
    assert.equal(res.payload.source, "manual-download");
    assert.equal(downloadCalls, 1);
  });

  it("P0-7: never calls renderAttachmentAnnotations for local EPUB uncached image/ink", async () => {
    let renderCalls = 0;
    const probes: ImageSourceProbes = {
      checkCache: async () => null,
      checkLocalAttachment: async () => true,
      renderAttachmentAnnotations: async () => {
        renderCalls += 1;
      },
    };
    const res = await resolveAnnotationImageSource({
      annotation: makeAnnotation({ attachmentFormat: "epub", type: "ink" }),
      mode: "batch",
      allowOnDemandDownload: false,
      probes,
      renderedAttachmentIds: new Set(),
    });
    assert.equal(renderCalls, 0);
    assert.equal(res.status, "pending-image");
    assert.ok(res.placeholderText.includes(PLACEHOLDER_MARKER));
  });

  it("P0-7: degrades cleanly to placeholder when PDF renderAttachmentAnnotations throws", async () => {
    let renderCalls = 0;
    const probes: ImageSourceProbes = {
      checkCache: async () => null,
      checkLocalAttachment: async () => true,
      renderAttachmentAnnotations: async () => {
        renderCalls += 1;
        throw new Error("corrupt or password-protected PDF");
      },
    };
    const res = await resolveAnnotationImageSource({
      annotation: makeAnnotation({ attachmentFormat: "pdf", type: "image" }),
      mode: "batch",
      allowOnDemandDownload: false,
      probes,
      renderedAttachmentIds: new Set(),
    });
    assert.equal(renderCalls, 1);
    assert.equal(res.status, "pending-image");
    assert.ok(res.placeholderText.includes(PLACEHOLDER_MARKER));
  });
});

describe("TransactionalImageUploader", () => {
  function makeLogger() {
    return new RedactedLogger({ sink: { write: () => undefined } });
  }

  it("validates MIME type and 10 MiB limit", () => {
    assert.equal(validateImagePayload("text/plain", 100).valid, false);
    assert.equal(
      validateImagePayload("image/png", MAX_IMAGE_BYTES).valid,
      true,
    );
    const over = validateImagePayload("image/png", MAX_IMAGE_BYTES + 1);
    assert.equal(over.valid, false);
    assert.equal(over.needsDownscale, true);
  });

  it("reserves tickets, uploads, commits, and invokes downscale hook when oversized", async () => {
    const released: string[][] = [];
    let downscaled = false;
    const client = {
      reserveUploadTickets: async (count: number) =>
        Array.from({ length: count }, (_, i) => ({ ticketId: `t-${i + 1}` })),
      uploadNoteImage: async (ticketId: string) => ({
        url: `https://xmnote/img/${ticketId}.png`,
      }),
      releaseUploadTickets: async (ids: string[]) => {
        released.push(ids);
      },
    } as unknown as XMNoteClient;

    const uploader = new TransactionalImageUploader({
      client,
      logger: makeLogger(),
      maxBytes: 4,
      downscaleImage: async () => {
        downscaled = true;
        return { bytes: new Uint8Array([1, 2]), mimeType: "image/jpeg" };
      },
    });

    const result = await uploader.uploadAndCommit(
      [
        {
          bytes: new Uint8Array([1, 2, 3, 4, 5, 6]),
          mimeType: "image/png",
          filename: "big.png",
          source: "cache",
        },
      ],
      async (urls, ids) => ({ urls, ids }),
    );

    assert.equal(downscaled, true);
    assert.equal(result.status, "committed");
    assert.deepEqual(released, []);
  });

  it("releases all unconsumed/failed tickets in finally when commit fails", async () => {
    const released: string[][] = [];
    const client = {
      reserveUploadTickets: async () => [
        { ticketId: "t-1" },
        { ticketId: "t-2" },
      ],
      uploadNoteImage: async (ticketId: string) => ({
        url: `https://xmnote/img/${ticketId}.png`,
      }),
      releaseUploadTickets: async (ids: string[]) => {
        released.push(ids);
      },
    } as unknown as XMNoteClient;

    const uploader = new TransactionalImageUploader({
      client,
      logger: makeLogger(),
    });

    await assert.rejects(
      () =>
        uploader.uploadAndCommit(
          [
            {
              bytes: new Uint8Array([1]),
              mimeType: "image/png",
              filename: "a.png",
              source: "cache",
            },
            {
              bytes: new Uint8Array([2]),
              mimeType: "image/png",
              filename: "b.png",
              source: "cache",
            },
          ],
          async () => {
            throw new Error("commit boom");
          },
        ),
      /commit boom/,
    );

    assert.deepEqual(released, [["t-1", "t-2"]]);
  });

  it("circuit-breaks batch immediately on business code 40007 and releases tickets", async () => {
    let reserveCalls = 0;
    const released: string[][] = [];
    const client = {
      reserveUploadTickets: async () => {
        reserveCalls += 1;
        return [{ ticketId: "t-quota" }];
      },
      uploadNoteImage: async () => {
        throw new BusinessCodeError(
          40007,
          "image quota exceeded",
          200,
          "http://primary",
        );
      },
      releaseUploadTickets: async (ids: string[]) => {
        released.push(ids);
      },
    } as unknown as XMNoteClient;

    const uploader = new TransactionalImageUploader({
      client,
      logger: makeLogger(),
    });

    const first = await uploader.uploadAndCommit(
      [
        {
          bytes: new Uint8Array([1]),
          mimeType: "image/png",
          filename: "a.png",
          source: "cache",
        },
      ],
      async () => "never",
    );
    assert.equal(first.status, "quota-circuit-broken");
    assert.equal(uploader.isCircuitBroken(), true);
    assert.deepEqual(released, [["t-quota"]]);

    // Second call short-circuits without reserving tickets
    const second = await uploader.uploadAndCommit(
      [
        {
          bytes: new Uint8Array([2]),
          mimeType: "image/png",
          filename: "b.png",
          source: "cache",
        },
      ],
      async () => "never",
    );
    assert.equal(second.status, "quota-circuit-broken");
    assert.equal(reserveCalls, 1);

    // Invalid MIME without downscale throws ValidationError
    await assert.rejects(
      () =>
        new TransactionalImageUploader({
          client,
          logger: makeLogger(),
        }).uploadAndCommit(
          [
            {
              bytes: new Uint8Array([1]),
              mimeType: "application/pdf",
              filename: "bad.pdf",
              source: "cache",
            },
          ],
          async () => "never",
        ),
      ValidationError,
    );
  });
});
