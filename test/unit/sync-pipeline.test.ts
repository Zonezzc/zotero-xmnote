import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executeImageBackfill } from "../../src/application/image-backfill";
import { executeSyncSession } from "../../src/application/sync-executor";
import { buildSyncPlan } from "../../src/application/sync-planner";
import {
  BusinessCodeError,
  DualEndpointOfflineError,
  TransportError,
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
import {
  createSyncProgressController,
  formatSyncReportSummary,
  showProgress,
} from "../../src/ui/notifier";
import { confirmSyncPlan } from "../../src/ui/sync-preview-dialog";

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

  it("degrades gracefully on BusinessCodeError 50001 during wishlist group move and still syncs all notes", async () => {
    const warnings: string[] = [];
    const createdNotes: XMNoteCreateNoteRequest[] = [];
    let patched: Record<string, unknown> | null = null;
    let movePayload: Record<string, unknown> | null = null;

    const client = {
      getAccessAuth: async () => ({
        endpoint: "http://primary",
        auth: { enabled: true, headerName: "X-XMNote-Access-Code" },
      }),
      listAllBooks: async () => [
        {
          id: 270,
          name: "种草书50001",
          isbn: "9787111213826",
          groupId: null,
          groupIds: null,
          groups: [{ id: 3, name: "待评估/种草池" }],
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
      listAllBookNotes: async () => [],
      patchBook: async (_id: number, payload: Record<string, unknown>) => {
        patched = payload;
        return { id: 270, name: "种草书50001" };
      },
      batchMoveBooksToGroup: async (payload: Record<string, unknown>) => {
        movePayload = payload;
        throw new BusinessCodeError(
          50001,
          "服务器内部错误",
          200,
          "http://primary",
        );
      },
      createNote: async (payload: XMNoteCreateNoteRequest) => {
        createdNotes.push(payload);
        return { id: 900 + createdNotes.length, bookId: payload.bookId };
      },
    } as unknown as XMNoteClient;

    const book = makeBook({
      key: "WISH50001",
      title: "种草书50001",
      isbn: "978-7-111-21382-6",
      attachments: [
        {
          id: 60,
          key: "ATT60",
          format: "pdf",
          annotations: [
            {
              id: 1,
              key: "H1",
              attachmentId: 60,
              attachmentKey: "ATT60",
              attachmentFormat: "pdf",
              type: "highlight",
              text: "First highlight text.",
              comment: "",
              pageLabel: "1",
              displayPosition: "p.1",
              positionFingerprint: "pdf:0:1,2,3,4",
              dateAddedMs: 1700000000000,
              tags: [],
            },
            {
              id: 2,
              key: "H2",
              attachmentId: 60,
              attachmentKey: "ATT60",
              attachmentFormat: "pdf",
              type: "highlight",
              text: "Second highlight text.",
              comment: "",
              pageLabel: "2",
              displayPosition: "p.2",
              positionFingerprint: "pdf:1:1,2,3,4",
              dateAddedMs: 1700000005000,
              tags: [],
            },
          ],
        },
      ],
    });

    const report = await executeSyncSession({
      zoteroBooks: [book],
      client,
      prefs: DEFAULT_PREFS,
      mode: "batch",
      imageProbes: {
        checkCache: async () => null,
        checkLocalAttachment: async () => false,
        renderAttachmentAnnotations: async () => undefined,
      },
      retryQueue: makeInMemoryRetryQueue(),
      logger: new RedactedLogger({
        sink: {
          write: (level, line) => {
            if (level === "warn") {
              warnings.push(line);
            }
          },
        },
      }),
    });

    assert.equal(patched?.["type"], 1);
    assert.equal(patched?.["sourceId"], 29);
    assert.equal(patched?.["readStatus"], 2);
    assert.equal(patched?.["groupId"], undefined);
    assert.deepEqual(movePayload, {
      ids: [270],
      targetGroupId: 1,
      sourceGroupId: 3,
    });
    assert.ok(
      warnings.some((line) => line.includes("50001")),
      "expected WARN log for 50001 group move rejection",
    );
    assert.equal(report.status, "completed");
    assert.equal(report.promotedBooks, 1);
    assert.equal(report.createdNotes, 2);
    assert.equal(report.warnings.length, 1);
    assert.equal(report.errors.length, 0);
    assert.deepEqual(
      createdNotes.map((n) => n.bookId),
      [270, 270],
    );
    const summary = formatSyncReportSummary(report);
    assert.ok(summary.includes("Warnings: 1"));
    assert.ok(summary.includes("Notes created: 2"));
  });

  it("does NOT swallow 40005 or TransportError thrown by batchMoveBooksToGroup", async () => {
    for (const testCase of [
      {
        error: new BusinessCodeError(
          40005,
          "unauthorized",
          200,
          "http://primary",
        ),
        expectedCode: 40005,
      },
      {
        error: new TransportError("network_reset", "http://primary", "reset"),
        expectedCode: undefined,
      },
    ]) {
      let createdNotes = 0;
      const client = {
        getAccessAuth: async () => ({
          endpoint: "http://primary",
          auth: { enabled: true, headerName: "X-XMNote-Access-Code" },
        }),
        listAllBooks: async () => [
          {
            id: 270,
            name: "种草书错误测试",
            isbn: "9787111213826",
            groupId: null,
            groupIds: null,
            groups: [{ id: 3, name: "待评估/种草池" }],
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
        listAllBookNotes: async () => [],
        patchBook: async () => ({ id: 270, name: "种草书错误测试" }),
        batchMoveBooksToGroup: async () => {
          throw testCase.error;
        },
        createNote: async () => {
          createdNotes += 1;
          return { id: 950, bookId: 270 };
        },
      } as unknown as XMNoteClient;

      const book = makeBook({
        key: "WISHERR",
        title: "种草书错误测试",
        isbn: "978-7-111-21382-6",
        attachments: [
          {
            id: 61,
            key: "ATT61",
            format: "pdf",
            annotations: [
              {
                id: 1,
                key: "H1",
                attachmentId: 61,
                attachmentKey: "ATT61",
                attachmentFormat: "pdf",
                type: "highlight",
                text: "Should not be created on fatal move failure.",
                comment: "",
                pageLabel: "1",
                displayPosition: "p.1",
                positionFingerprint: "pdf:0:1,2,3,4",
                dateAddedMs: 1700000000000,
                tags: [],
              },
            ],
          },
        ],
      });

      const report = await executeSyncSession({
        zoteroBooks: [book],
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
      });

      assert.equal(report.status, "partial");
      assert.equal(report.promotedBooks, 0);
      assert.equal(report.createdNotes, 0);
      assert.equal(createdNotes, 0);
      assert.equal(report.warnings.length, 0);
      assert.equal(report.errors.length, 1);
      assert.equal(report.errors[0]?.code, testCase.expectedCode);
    }
  });
});

interface RecordedProgressWindow {
  headline: string;
  initialText: string;
  texts: string[];
  progress: number | null;
  shown: boolean;
  closed: boolean;
  closeCalls: number;
  startCloseTimerCalls: number[];
}

async function withMockZoteroUi(
  options: {
    onConfirm?: (
      windows: RecordedProgressWindow[],
      parent: unknown,
      title: string,
      message: string,
    ) => boolean;
    onConfirmCheck?: (
      windows: RecordedProgressWindow[],
      parent: unknown,
      title: string,
      message: string,
      checkMsg: string,
      checkState: { value: boolean },
    ) => boolean;
  },
  fn: (windows: RecordedProgressWindow[]) => Promise<void>,
): Promise<void> {
  const globalObj = globalThis as Record<string, unknown>;
  const prevZotero = globalObj.Zotero;
  const prevServices = globalObj.Services;
  const windows: RecordedProgressWindow[] = [];

  class FakeProgressWindow {
    private readonly record: RecordedProgressWindow;
    public readonly ItemProgress: new (
      icon: string,
      text: string,
    ) => {
      setText(text: string): void;
      setProgress(percent: number): void;
    };

    constructor(_opts?: { window?: Window; closeOnClick?: boolean }) {
      const record: RecordedProgressWindow = {
        headline: "",
        initialText: "",
        texts: [],
        progress: null,
        shown: false,
        closed: false,
        closeCalls: 0,
        startCloseTimerCalls: [],
      };
      this.record = record;
      windows.push(record);
      this.ItemProgress = class {
        constructor(_icon: string, text: string) {
          record.initialText = text;
          record.texts.push(text);
        }

        setText(text: string): void {
          record.texts.push(text);
        }

        setProgress(percent: number): void {
          record.progress = percent;
        }
      };
    }

    changeHeadline(title: string): void {
      this.record.headline = title;
    }

    show(): boolean {
      this.record.shown = true;
      return true;
    }

    startCloseTimer(ms: number): void {
      this.record.startCloseTimerCalls.push(ms);
    }

    close(): void {
      this.record.closed = true;
      this.record.closeCalls += 1;
    }
  }

  globalObj.Zotero = {
    ProgressWindow: FakeProgressWindow,
  };
  globalObj.Services = {
    prompt: {
      confirm: (parent: unknown, title: string, message: string) =>
        options.onConfirm
          ? options.onConfirm(windows, parent, title, message)
          : false,
      confirmCheck: (
        parent: unknown,
        title: string,
        message: string,
        checkMsg: string,
        checkState: { value: boolean },
      ) =>
        options.onConfirmCheck
          ? options.onConfirmCheck(
              windows,
              parent,
              title,
              message,
              checkMsg,
              checkState,
            )
          : false,
    },
  };

  try {
    await fn(windows);
  } finally {
    if (prevZotero === undefined) {
      delete globalObj.Zotero;
    } else {
      globalObj.Zotero = prevZotero;
    }
    if (prevServices === undefined) {
      delete globalObj.Services;
    } else {
      globalObj.Services = prevServices;
    }
  }
}

describe("ProgressWindow lifecycle around preview confirmation", () => {
  it("closes planning ProgressWindow before Services.prompt.confirm and opens none on Cancel", async () => {
    let writes = 0;
    const client = {
      getAccessAuth: async () => ({
        endpoint: "http://primary",
        auth: { enabled: true, headerName: "X-XMNote-Access-Code" },
      }),
      listAllBooks: async () => [
        {
          id: 10,
          name: "Matched Book",
          isbn: "9780306406157",
          groupId: 1,
          type: 1,
        },
      ],
      listGroups: async () => [{ id: 1, name: "阅读" }],
      listSources: async () => [{ id: 29, name: "Zotero" }],
      listTags: async () => [],
      listAllBookNotes: async () => [],
      createNote: async () => {
        writes += 1;
        return { id: 99, bookId: 10 };
      },
    } as unknown as XMNoteClient;

    await withMockZoteroUi(
      {
        onConfirm: (windows, _parent, title) => {
          assert.equal(title, "XMnote Sync Preview");
          assert.equal(windows.length, 1);
          assert.deepEqual(windows[0].texts, [
            "Preparing 1 item(s)...",
            "Probing XMNote endpoints...",
            "Loading XMNote library snapshot...",
            'Loading existing notes for "Matched Book"...',
          ]);
          assert.equal(windows[0].closed, true);
          assert.equal(windows[0].closeCalls, 1);
          assert.deepEqual(windows[0].startCloseTimerCalls, []);
          return false;
        },
      },
      async (windows) => {
        const progress = createSyncProgressController({
          title: "Zotero Xmnote Plugin",
          initialMessage: "Preparing 1 item(s)...",
          addonRef: "zonezzc",
        });

        const report = await executeSyncSession({
          zoteroBooks: [
            makeBook({
              key: "MATCH",
              title: "Matched Book",
              isbn: "0-306-40615-2",
            }),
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
          confirmPlan: (plan) =>
            progress.confirmWithProgress(() => confirmSyncPlan(plan)),
          onProgress: (msg) => progress.update(msg),
        });
        progress.finishReport(report);

        assert.equal(report.status, "cancelled");
        assert.equal(writes, 0);
        assert.equal(windows.length, 1);
        assert.equal(windows[0].closed, true);
        assert.equal(windows[0].closeCalls, 1);
        assert.deepEqual(windows[0].startCloseTimerCalls, []);
      },
    );
  });

  it("opens a fresh ProgressWindow on Confirm, transitions to Syncing to XMNote..., and starts close timer", async () => {
    await withMockZoteroUi(
      {
        onConfirm: (windows, _parent, title) => {
          assert.equal(title, "XMnote Sync Preview");
          assert.equal(windows.length, 1);
          assert.equal(windows[0].closed, true);
          assert.equal(windows[0].closeCalls, 1);
          return true;
        },
      },
      async (windows) => {
        const client = {
          getAccessAuth: async () => ({
            endpoint: "http://primary",
            auth: { enabled: true, headerName: "X-XMNote-Access-Code" },
          }),
          listAllBooks: async () => [
            {
              id: 10,
              name: "Matched Book",
              isbn: "9780306406157",
              groupId: 1,
              type: 1,
            },
          ],
          listGroups: async () => [{ id: 1, name: "阅读" }],
          listSources: async () => [{ id: 29, name: "Zotero" }],
          listTags: async () => [],
          listAllBookNotes: async () => [],
          createNote: async (payload: XMNoteCreateNoteRequest) => {
            assert.equal(windows.length, 2);
            assert.equal(windows[1].shown, true);
            assert.equal(windows[1].closed, false);
            assert.equal(windows[1].initialText, "Syncing to XMNote...");
            assert.equal(windows[1].texts.at(-1), "Syncing to XMNote...");
            return { id: 101, bookId: payload.bookId };
          },
        } as unknown as XMNoteClient;

        const book = makeBook({
          key: "MATCH",
          title: "Matched Book",
          isbn: "0-306-40615-2",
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
                  type: "highlight",
                  text: "A fresh highlight to sync.",
                  comment: "",
                  pageLabel: "12",
                  displayPosition: "p.12",
                  positionFingerprint: "pdf:11:1,2,3,4",
                  dateAddedMs: 1700000000000,
                  tags: [],
                },
              ],
            },
          ],
        });

        const progress = createSyncProgressController({
          title: "Zotero Xmnote Plugin",
          initialMessage: "Preparing 1 item(s)...",
          addonRef: "zonezzc",
        });

        const report = await executeSyncSession({
          zoteroBooks: [book],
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
          confirmPlan: (plan) =>
            progress.confirmWithProgress(() => confirmSyncPlan(plan)),
          onProgress: (msg) => progress.update(msg),
        });
        progress.finishReport(report);

        const expectedSummary = formatSyncReportSummary(report);
        assert.equal(report.status, "completed");
        assert.equal(report.createdNotes, 1);
        assert.ok(expectedSummary.includes("Notes created: 1"));
        assert.equal(windows.length, 2);
        assert.equal(windows[0].closed, true);
        assert.equal(windows[1].closed, false);
        assert.equal(windows[1].texts.at(-1), expectedSummary);
        assert.equal(windows[1].progress, 100);
        assert.deepEqual(windows[1].startCloseTimerCalls, [4000]);
      },
    );
  });

  it("handles single-manual allowOnDemandDownload re-plan cleanly on the fresh ProgressWindow", async () => {
    await withMockZoteroUi(
      {
        onConfirmCheck: (
          windows,
          _parent,
          title,
          _message,
          _checkMsg,
          checkState,
        ) => {
          assert.equal(title, "XMnote Sync Preview");
          assert.equal(windows.length, 1);
          assert.equal(windows[0].closed, true);
          assert.equal(windows[0].closeCalls, 1);
          checkState.value = true;
          return true;
        },
      },
      async (windows) => {
        let downloaded = false;
        const client = {
          getAccessAuth: async () => ({
            endpoint: "http://primary",
            auth: { enabled: true, headerName: "X-XMNote-Access-Code" },
          }),
          listAllBooks: async () => [
            {
              id: 10,
              name: "Matched Book",
              isbn: "9780306406157",
              groupId: 1,
              type: 1,
            },
          ],
          listGroups: async () => [{ id: 1, name: "阅读" }],
          listSources: async () => [{ id: 29, name: "Zotero" }],
          listTags: async () => [],
          listAllBookNotes: async () => [],
          createNote: async (payload: XMNoteCreateNoteRequest) => {
            assert.equal(windows.length, 2);
            assert.ok(
              windows[1].texts.includes("Loading XMNote library snapshot..."),
            );
            assert.equal(windows[1].texts.at(-1), "Syncing to XMNote...");
            return { id: 102, bookId: payload.bookId };
          },
        } as unknown as XMNoteClient;

        const book = makeBook({
          key: "MATCH",
          title: "Matched Book",
          isbn: "0-306-40615-2",
          attachments: [
            {
              id: 50,
              key: "ATT50",
              format: "pdf",
              annotations: [
                {
                  id: 1,
                  key: "IMG1",
                  attachmentId: 50,
                  attachmentKey: "ATT50",
                  attachmentFormat: "pdf",
                  type: "image",
                  text: "",
                  comment: "",
                  pageLabel: "5",
                  displayPosition: "p.5",
                  positionFingerprint: "pdf:4:1,2,3,4",
                  dateAddedMs: 1700000000000,
                  tags: [],
                },
              ],
            },
          ],
        });

        const progress = createSyncProgressController({
          title: "Zotero Xmnote Plugin",
          initialMessage: "Preparing 1 item(s)...",
          addonRef: "zonezzc",
        });

        const report = await executeSyncSession({
          zoteroBooks: [book],
          client,
          prefs: DEFAULT_PREFS,
          mode: "single-manual",
          imageProbes: {
            checkCache: async () => null,
            checkLocalAttachment: async () => false,
            renderAttachmentAnnotations: async () => undefined,
            downloadSingleBookAttachment: async () => {
              downloaded = true;
              return false;
            },
          },
          retryQueue: makeInMemoryRetryQueue(),
          logger: new RedactedLogger({ sink: { write: () => undefined } }),
          confirmPlan: (plan) =>
            progress.confirmWithProgress(() => confirmSyncPlan(plan)),
          onProgress: (msg) => progress.update(msg),
        });
        progress.finishReport(report);

        assert.equal(downloaded, true);
        assert.equal(report.status, "completed");
        assert.equal(report.createdPlaceholders, 1);
        assert.equal(windows.length, 2);
        assert.equal(windows[0].closed, true);
        assert.equal(windows[1].texts.at(-1), formatSyncReportSummary(report));
        assert.equal(windows[1].progress, 100);
        assert.deepEqual(windows[1].startCloseTimerCalls, [4000]);
      },
    );
  });

  it("handles pre-confirmation offline, confirmation error, and idempotent showProgress.close()", async () => {
    // 1. Dual-endpoint offline during probe
    await withMockZoteroUi(
      {
        onConfirm: () => {
          throw new Error("confirmSyncPlan must not run when offline");
        },
      },
      async (windows) => {
        const client = {
          getAccessAuth: async () => {
            throw new DualEndpointOfflineError(["http://a", "http://b"], []);
          },
        } as unknown as XMNoteClient;

        const progress = createSyncProgressController({
          title: "Zotero Xmnote Plugin",
          initialMessage: "Preparing 1 item(s)...",
          addonRef: "zonezzc",
        });
        const report = await executeSyncSession({
          zoteroBooks: [makeBook({ key: "OFFLINE1" })],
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
          confirmPlan: (plan) =>
            progress.confirmWithProgress(() => confirmSyncPlan(plan)),
          onProgress: (msg) => progress.update(msg),
        });
        progress.finishReport(report);

        assert.equal(report.status, "offline");
        assert.equal(windows.length, 1);
        assert.equal(windows[0].closed, false);
        assert.equal(windows[0].texts.at(-1), formatSyncReportSummary(report));
        assert.equal(windows[0].progress, 100);
        assert.deepEqual(windows[0].startCloseTimerCalls, [5000]);
      },
    );

    // 2. Error thrown inside confirmSyncPlan (after planning window closed)
    await withMockZoteroUi(
      {
        onConfirm: () => {
          throw new Error("prompt boom");
        },
      },
      async (windows) => {
        const client = {
          getAccessAuth: async () => ({
            endpoint: "http://primary",
            auth: { enabled: true, headerName: "X-XMNote-Access-Code" },
          }),
          listAllBooks: async () => [],
          listGroups: async () => [{ id: 1, name: "阅读" }],
          listSources: async () => [{ id: 29, name: "Zotero" }],
          listTags: async () => [],
        } as unknown as XMNoteClient;

        const progress = createSyncProgressController({
          title: "Zotero Xmnote Plugin",
          initialMessage: "Preparing 1 item(s)...",
          addonRef: "zonezzc",
        });
        try {
          await executeSyncSession({
            zoteroBooks: [makeBook({ key: "ERR1" })],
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
            confirmPlan: (plan) =>
              progress.confirmWithProgress(() => confirmSyncPlan(plan)),
            onProgress: (msg) => progress.update(msg),
          });
          assert.fail("Expected prompt boom");
        } catch (error) {
          progress.fail(
            `Sync failed: ${error instanceof Error ? error.message : String(error)}`,
            5000,
          );
        }

        assert.equal(windows.length, 2);
        assert.equal(windows[0].closed, true);
        assert.equal(windows[1].texts.at(-1), "Sync failed: prompt boom");
        assert.equal(windows[1].progress, 100);
        assert.deepEqual(windows[1].startCloseTimerCalls, [5000]);
      },
    );

    // 3. Idempotent showProgress.close() and no-op update/finish after close
    await withMockZoteroUi({}, async (windows) => {
      const handle = showProgress("Title", "Initial", "zonezzc");
      handle.close();
      handle.close();
      handle.update("After close");
      handle.finish("Finish after close", 3000);

      assert.equal(windows.length, 1);
      assert.equal(windows[0].closeCalls, 1);
      assert.deepEqual(windows[0].texts, ["Initial"]);
      assert.equal(windows[0].progress, null);
      assert.deepEqual(windows[0].startCloseTimerCalls, []);
    });
  });
});
