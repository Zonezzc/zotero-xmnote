import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executeImageBackfill } from "../../src/application/image-backfill";
import { executeSyncSession } from "../../src/application/sync-executor";
import { buildSyncPlan } from "../../src/application/sync-planner";
import {
  BusinessCodeError,
  DualEndpointOfflineError,
} from "../../src/domain/errors";
import { PLACEHOLDER_MARKER } from "../../src/domain/image-policy";
import {
  DEFAULT_PREFS,
  type XMNoteBook,
  type XMNoteCreateNoteRequest,
  type XMNoteNote,
  type ZoteroBookRecord,
} from "../../src/domain/models";
import { TransactionalImageUploader } from "../../src/infra/image-uploader";
import { RedactedLogger } from "../../src/infra/redacted-logger";
import { RetryQueueStore } from "../../src/infra/retry-queue-store";
import type { XMNoteClient } from "../../src/infra/xmnote-client";

function makeInMemoryRetryQueue() {
  let content = "";
  const store = new RetryQueueStore({
    logger: new RedactedLogger({ sink: { write: () => undefined } }),
    io: {
      getQueuePath: () => "/mem/retry-queue.json",
      exists: async () => content.length > 0,
      readUTF8: async () => content,
      writeUTF8: async (_p, c) => {
        content = c;
      },
      makeDirectory: async () => undefined,
    },
  });
  return store;
}

function makeBook(overrides: Partial<ZoteroBookRecord>): ZoteroBookRecord {
  return {
    id: 1,
    key: "K1",
    title: "默认书名",
    authors: ["作者A"],
    translators: [],
    isbn: "",
    publisher: "",
    pubDate: "",
    summary: "",
    numPages: null,
    collections: [],
    tags: [],
    attachments: [],
    notes: [],
    ...overrides,
  };
}

describe("Sync planner & executor end-to-end", () => {
  it("loads remote notes ONLY for matched non-ambiguous books and honors Dry-Run cancellation", async () => {
    const noteQueries: number[] = [];
    let writes = 0;

    const remoteBooks: XMNoteBook[] = [
      {
        id: 10,
        name: "Matched Book",
        isbn: "9780306406157",
        groupId: 1,
        type: 1,
      },
      {
        id: 20,
        name: "Unrelated Book",
        isbn: "9787111213826",
        groupId: 1,
        type: 1,
      },
      {
        id: 30,
        name: "Ambiguous Book",
        author: "Different",
        isbn: "",
        groupId: 1,
        type: 1,
      },
    ];

    const client = {
      getAccessAuth: async () => ({
        endpoint: "http://primary",
        auth: { enabled: true, headerName: "X-XMNote-Access-Code" },
      }),
      listAllBooks: async () => remoteBooks,
      listGroups: async () => [{ id: 1, name: "阅读" }],
      listSources: async () => [{ id: 29, name: "Zotero" }],
      listTags: async () => [],
      listAllBookNotes: async (bookId: number) => {
        noteQueries.push(bookId);
        return [];
      },
      createBook: async () => {
        writes += 1;
        return { id: 99, name: "new" };
      },
      createNote: async () => {
        writes += 1;
        return { id: 999, bookId: 10 };
      },
    } as unknown as XMNoteClient;

    const report = await executeSyncSession({
      zoteroBooks: [
        makeBook({
          key: "MATCH",
          title: "Matched Book",
          isbn: "0-306-40615-2",
        }),
        makeBook({ key: "AMBIG", title: "Ambiguous Book", authors: ["Other"] }),
      ],
      client,
      prefs: DEFAULT_PREFS,
      mode: "batch",
      imageProbes: {
        checkCache: async () => null,
        checkLocalAttachment: async () => false,
        renderAttachmentAnnotations: async () => undefined,
      },
      retryQueue: makeInMemoryRetryQueue(),
      logger: new RedactedLogger({ sink: { write: () => undefined } }),
      confirmPlan: async (plan) => {
        assert.equal(plan.existingBooksAppended.length, 1);
        assert.equal(plan.ambiguousBooks.length, 1);
        return { proceed: false };
      },
    });

    assert.equal(report.status, "cancelled");
    assert.deepEqual(noteQueries, [10]);
    assert.equal(writes, 0);
  });

  it("enqueues item keys into retry queue when both endpoints are offline", async () => {
    const retryQueue = makeInMemoryRetryQueue();
    const client = {
      getAccessAuth: async () => {
        throw new DualEndpointOfflineError(["http://a", "http://b"], []);
      },
    } as unknown as XMNoteClient;

    const report = await executeSyncSession({
      zoteroBooks: [
        makeBook({ key: "OFFLINE1" }),
        makeBook({ key: "OFFLINE2" }),
      ],
      client,
      prefs: DEFAULT_PREFS,
      mode: "batch",
      imageProbes: {
        checkCache: async () => null,
        checkLocalAttachment: async () => false,
        renderAttachmentAnnotations: async () => undefined,
      },
      retryQueue,
      logger: new RedactedLogger({ sink: { write: () => undefined } }),
    });

    assert.equal(report.status, "offline");
    assert.deepEqual(report.queuedOfflineKeys, ["OFFLINE1", "OFFLINE2"]);
    const queued = await retryQueue.load();
    assert.deepEqual(
      queued.map((e) => e.itemKey),
      ["OFFLINE1", "OFFLINE2"],
    );
  });

  it("promotes wishlist book, backfills placeholder, degrades on 40007, and avoids WebDAV", async () => {
    const createdNotes: XMNoteCreateNoteRequest[] = [];
    const backfilled: Array<{ id: number; urls: string[] }> = [];
    let movedTo: { targetGroupId: number; sourceGroupId?: number } | null =
      null;
    let patched: Record<string, unknown> | null = null;
    let downloadCalled = false;

    const remotePlaceholder: XMNoteNote = {
      id: 700,
      bookId: 10,
      content: `[图片标注 · 第 5 页] ${PLACEHOLDER_MARKER}`,
      idea: "保留的想法",
      position: "p.5",
      createdTime: 1700000000000,
      images: [],
    };

    const client = {
      getAccessAuth: async () => ({
        endpoint: "http://primary",
        auth: { enabled: true, headerName: "X-XMNote-Access-Code" },
      }),
      listAllBooks: async () => [
        {
          id: 10,
          name: "种草测试书",
          isbn: "9787111213826",
          groupId: 3,
          sourceId: 30,
          type: 0,
          readStatus: 1,
        },
      ],
      listGroups: async () => [
        { id: 1, name: "阅读" },
        { id: 3, name: "待评估/种草池" },
      ],
      listSources: async () => [
        { id: 29, name: "Zotero" },
        { id: 30, name: "未拥有/种草" },
      ],
      listTags: async () => [],
      listAllBookNotes: async () => [remotePlaceholder],
      getNote: async () => remotePlaceholder,
      patchBook: async (_id: number, payload: Record<string, unknown>) => {
        patched = payload;
        return { id: 10, name: "种草测试书" };
      },
      batchMoveBooksToGroup: async (payload: {
        ids: number[];
        targetGroupId: number;
        sourceGroupId?: number;
      }) => {
        movedTo = {
          targetGroupId: payload.targetGroupId,
          sourceGroupId: payload.sourceGroupId,
        };
      },
      createNote: async (payload: XMNoteCreateNoteRequest) => {
        createdNotes.push(payload);
        return { id: 800 + createdNotes.length, bookId: payload.bookId };
      },
      reserveUploadTickets: async () => [{ ticketId: "t-1" }],
      uploadNoteImage: async () => {
        throw new BusinessCodeError(40007, "quota", 200, "http://primary");
      },
      releaseUploadTickets: async () => undefined,
      backfillPlaceholderNote: async (id: number, urls: string[]) => {
        backfilled.push({ id, urls });
        return remotePlaceholder;
      },
    } as unknown as XMNoteClient;

    const book = makeBook({
      key: "WISH01",
      title: "种草测试书",
      isbn: "978-7-111-21382-6",
      attachments: [
        {
          id: 50,
          key: "ATT50",
          format: "pdf",
          annotations: [
            {
              id: 1,
              key: "A1",
              attachmentId: 50,
              attachmentKey: "ATT50",
              attachmentFormat: "pdf",
              type: "image",
              text: "",
              comment: "保留的想法",
              pageLabel: "5",
              displayPosition: "p.5",
              positionFingerprint: "pdf:4:1,2,3,4",
              dateAddedMs: 1700000000000,
              tags: [],
            },
            {
              id: 2,
              key: "A2",
              attachmentId: 50,
              attachmentKey: "ATT50",
              attachmentFormat: "pdf",
              type: "ink",
              text: "",
              comment: "",
              pageLabel: "11",
              displayPosition: "p.11",
              positionFingerprint: "pdf:10:5,6,7,8",
              dateAddedMs: 1700000100000,
              tags: [],
            },
          ],
        },
      ],
    });

    const probes = {
      checkCache: async () => ({
        bytes: new Uint8Array([1, 2, 3]),
        mimeType: "image/png",
        filename: "cached.png",
      }),
      checkLocalAttachment: async () => false,
      renderAttachmentAnnotations: async () => undefined,
      downloadSingleBookAttachment: async () => {
        downloadCalled = true;
        return false;
      },
    };

    const plan = await buildSyncPlan({
      zoteroBooks: [book],
      client,
      prefs: DEFAULT_PREFS,
      mode: "batch",
      activeEndpoint: "http://primary",
      imageProbes: probes,
    });
    assert.equal(plan.booksToPromote.length, 1);
    assert.equal(plan.imagesToBackfill.length, 1);
    assert.equal(plan.notesToCreate.length, 1);
    assert.equal(downloadCalled, false);

    const report = await executeSyncSession({
      zoteroBooks: [book],
      client,
      prefs: DEFAULT_PREFS,
      mode: "batch",
      imageProbes: probes,
      retryQueue: makeInMemoryRetryQueue(),
      logger: new RedactedLogger({ sink: { write: () => undefined } }),
    });

    assert.equal(report.promotedBooks, 1);
    assert.equal(report.imageQuotaCircuitBroken, true);
    assert.equal(report.createdPlaceholders, 1);
    assert.equal(backfilled.length, 0);
    assert.equal(patched?.["type"], 1);
    assert.equal(patched?.["readStatus"], 2);
    assert.deepEqual(movedTo, { targetGroupId: 1, sourceGroupId: 3 });
    assert.ok(createdNotes[0].content?.includes(PLACEHOLDER_MARKER));
    assert.equal(downloadCalled, false);
  });

  it("P1-7: queues item keys when XMNote goes offline mid-session during buildSyncPlan", async () => {
    const retryQueue = makeInMemoryRetryQueue();
    const client = {
      getAccessAuth: async () => ({
        endpoint: "http://primary",
        auth: { enabled: true, headerName: "X-XMNote-Access-Code" },
      }),
      listAllBooks: async () => {
        throw new DualEndpointOfflineError(["http://primary"], []);
      },
      listGroups: async () => [],
      listSources: async () => [],
      listTags: async () => [],
    } as unknown as XMNoteClient;

    const report = await executeSyncSession({
      zoteroBooks: [makeBook({ key: "MIDOFFLINE1" })],
      client,
      prefs: DEFAULT_PREFS,
      mode: "batch",
      imageProbes: {
        checkCache: async () => null,
        checkLocalAttachment: async () => false,
        renderAttachmentAnnotations: async () => undefined,
      },
      retryQueue,
      logger: new RedactedLogger({ sink: { write: () => undefined } }),
    });

    assert.equal(report.status, "offline");
    assert.deepEqual(report.queuedOfflineKeys, ["MIDOFFLINE1"]);
    assert.equal(report.errors[0]?.stage, "plan");
    const queued = await retryQueue.load();
    assert.deepEqual(
      queued.map((e) => e.itemKey),
      ["MIDOFFLINE1"],
    );
  });

  it("P2-3: executeImageBackfill checks uploader.isCircuitBroken() before calling client.getNote()", async () => {
    let getNoteCalls = 0;
    const client = {
      reserveUploadTickets: async () => [{ ticketId: "t-1" }],
      uploadNoteImage: async () => {
        throw new BusinessCodeError(40007, "quota", 200, "http://primary");
      },
      releaseUploadTickets: async () => undefined,
      getNote: async () => {
        getNoteCalls += 1;
        return {
          id: 900,
          bookId: 10,
          content: `[图片标注 · 第 1 页] ${PLACEHOLDER_MARKER}`,
          images: [],
        };
      },
    } as unknown as XMNoteClient;

    const uploader = new TransactionalImageUploader({
      client,
      logger: new RedactedLogger({ sink: { write: () => undefined } }),
    });

    // Trip the circuit breaker first
    const trip = await uploader.uploadAndCommit(
      [
        {
          bytes: new Uint8Array([1, 2]),
          mimeType: "image/png",
          filename: "a.png",
          source: "cache",
        },
      ],
      async () => "never",
    );
    assert.equal(trip.status, "quota-circuit-broken");

    const backfill = await executeImageBackfill({
      client,
      uploader,
      targetNoteId: 900,
      imagePayload: {
        bytes: new Uint8Array([3, 4]),
        mimeType: "image/png",
        filename: "b.png",
        source: "cache",
      },
    });
    assert.equal(backfill.status, "quota-circuit-broken");
    assert.equal(getNoteCalls, 0);
  });
});
