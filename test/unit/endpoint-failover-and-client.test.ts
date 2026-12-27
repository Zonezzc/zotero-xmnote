import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BusinessCodeError,
  DualEndpointOfflineError,
  HttpStatusError,
  TransportError,
  ValidationError,
  WriteAmbiguityError,
} from "../../src/domain/errors";
import { PLACEHOLDER_MARKER } from "../../src/domain/image-policy";
import { EndpointFailoverController } from "../../src/infra/endpoint-failover";
import {
  classifyStatusZeroTransportError,
  encodeMultipartFormData,
  type HttpRequestOptions,
  type HttpTransport,
  NS_ERROR_CONNECTION_REFUSED,
  NS_ERROR_PROXY_CONNECTION_REFUSED,
  NS_ERROR_UNKNOWN_HOST,
} from "../../src/infra/http-transport";
import { RedactedLogger } from "../../src/infra/redacted-logger";
import { HttpXMNoteClient } from "../../src/infra/xmnote-client";

const PRIMARY = "http://primary.local:8090";
const FALLBACK = "http://fallback.local:8090";

function makeController(transport: HttpTransport) {
  const logger = new RedactedLogger({ sink: { write: () => undefined } });
  return new EndpointFailoverController({
    config: {
      primaryBaseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      accessCode: "abc12345",
      connectTimeoutMs: 1000,
      requestTimeoutMs: 2000,
      uploadTimeoutMs: 3000,
    },
    transport,
    logger,
  });
}

describe("EndpointFailoverController strict error-code boundaries", () => {
  it("switches to fallback on transport failure during pre-flight probe", async () => {
    const calls: string[] = [];
    const controller = makeController({
      async send(opts) {
        calls.push(`${opts.method} ${opts.url}`);
        if (opts.endpoint === PRIMARY) {
          throw new TransportError("connection_refused", PRIMARY, "refused");
        }
        return {
          status: 200,
          text: JSON.stringify({
            code: 200,
            data: { enabled: true, headerName: "X-XMNote-Access-Code" },
            msg: "success",
          }),
        };
      },
    });

    const result = await controller.probeAndSelectEndpoint();
    assert.equal(result.endpoint, FALLBACK);
    assert.equal(controller.getActiveEndpoint(), FALLBACK);
    assert.deepEqual(calls, [
      `GET ${PRIMARY}/api/v1/settings/access-auth`,
      `GET ${FALLBACK}/api/v1/settings/access-auth`,
    ]);
  });

  it("throws DualEndpointOfflineError when both endpoints fail transport", async () => {
    const controller = makeController({
      async send(opts) {
        throw new TransportError("connect_timeout", opts.endpoint, "timeout");
      },
    });

    await assert.rejects(
      () => controller.probeAndSelectEndpoint(),
      DualEndpointOfflineError,
    );
  });

  for (const status of [401, 403, 404, 500]) {
    it(`NEVER fails over on HTTP ${status}`, async () => {
      const calls: string[] = [];
      const controller = makeController({
        async send(opts) {
          calls.push(opts.endpoint);
          return { status, text: "error body" };
        },
      });

      await assert.rejects(
        () => controller.requestJson({ method: "GET", path: "/api/v1/books" }),
        (err: unknown) =>
          err instanceof HttpStatusError && err.status === status,
      );
      assert.deepEqual(calls, [PRIMARY]);
    });
  }

  for (const code of [40002, 40007]) {
    it(`NEVER fails over on XMNote business code ${code}`, async () => {
      const calls: string[] = [];
      const controller = makeController({
        async send(opts) {
          calls.push(opts.endpoint);
          return {
            status: 200,
            text: JSON.stringify({ code, data: null, msg: `biz-${code}` }),
          };
        },
      });

      await assert.rejects(
        () => controller.requestJson({ method: "GET", path: "/api/v1/books" }),
        (err: unknown) =>
          err instanceof BusinessCodeError && err.businessCode === code,
      );
      assert.deepEqual(calls, [PRIMARY]);
    });
  }

  it("NEVER fails over on AbortError", async () => {
    const calls: string[] = [];
    const controller = makeController({
      async send(opts) {
        calls.push(opts.endpoint);
        throw new TransportError("aborted", opts.endpoint, "aborted");
      },
    });

    await assert.rejects(
      () => controller.requestJson({ method: "GET", path: "/api/v1/books" }),
      (err: unknown) => err instanceof TransportError && err.kind === "aborted",
    );
    assert.deepEqual(calls, [PRIMARY]);
  });

  it("reconciles on fallback after post-send write timeout and skips replay when landed", async () => {
    const calls: string[] = [];
    const controller = makeController({
      async send(opts) {
        calls.push(`${opts.method} ${opts.url}`);
        if (opts.endpoint === PRIMARY && opts.method === "POST") {
          throw new TransportError(
            "request_timeout",
            PRIMARY,
            "timeout after dispatch",
            { afterSend: true },
          );
        }
        return {
          status: 200,
          text: JSON.stringify({
            code: 200,
            data: { id: 999, name: "Created Book" },
            msg: "success",
          }),
        };
      },
    });

    const entity = await controller.requestJson<{ id: number; name: string }>({
      method: "POST",
      path: "/api/v1/books",
      body: JSON.stringify({ name: "Created Book", type: 1 }),
      reconcileAfterWriteFailure: async (readFromFallback) => {
        return readFromFallback<{ id: number; name: string }>(
          "/api/v1/books/999",
        );
      },
    });

    assert.equal(entity.id, 999);
    assert.deepEqual(calls, [
      `POST ${PRIMARY}/api/v1/books`,
      `GET ${FALLBACK}/api/v1/books/999`,
    ]);
  });

  it("replays write once on fallback only when reconciliation confirms absence", async () => {
    const calls: string[] = [];
    const controller = makeController({
      async send(opts) {
        calls.push(`${opts.method} ${opts.url}`);
        if (opts.endpoint === PRIMARY && opts.method === "POST") {
          throw new TransportError("network_reset", PRIMARY, "reset", {
            afterSend: true,
          });
        }
        if (opts.method === "GET") {
          return {
            status: 200,
            text: JSON.stringify({ code: 200, data: { list: [] }, msg: "ok" }),
          };
        }
        return {
          status: 200,
          text: JSON.stringify({
            code: 200,
            data: { id: 1001, name: "New" },
            msg: "ok",
          }),
        };
      },
    });

    const result = await controller.requestJson<{ id: number }>({
      method: "POST",
      path: "/api/v1/books",
      body: JSON.stringify({ name: "New", type: 1 }),
      reconcileAfterWriteFailure: async (readFromFallback) => {
        const res = await readFromFallback<{ list: Array<{ id: number }> }>(
          "/api/v1/books?page=1&pageSize=10",
        );
        return res.list[0];
      },
    });

    assert.equal(result.id, 1001);
    assert.deepEqual(calls, [
      `POST ${PRIMARY}/api/v1/books`,
      `GET ${FALLBACK}/api/v1/books?page=1&pageSize=10`,
      `POST ${FALLBACK}/api/v1/books`,
    ]);
  });

  it("throws WriteAmbiguityError when a write fails after send with no reconciler", async () => {
    const controller = makeController({
      async send() {
        throw new TransportError("request_timeout", PRIMARY, "timeout", {
          afterSend: true,
        });
      },
    });

    await assert.rejects(
      () =>
        controller.requestJson({
          method: "POST",
          path: "/api/v1/books/batch-update",
          body: "{}",
        }),
      WriteAmbiguityError,
    );
  });
});

describe("HttpXMNoteClient zero-delete & safe placeholder backfill", () => {
  it("exposes zero delete methods on the client instance", () => {
    const client = new HttpXMNoteClient(
      makeController({
        async send() {
          return { status: 200, text: '{"code":200,"data":{},"msg":"ok"}' };
        },
      }),
    );
    const protoMethods = Object.getOwnPropertyNames(
      Object.getPrototypeOf(client),
    );
    const forbidden = protoMethods.filter((name) =>
      name.toLowerCase().includes("delete"),
    );
    assert.deepEqual(forbidden, []);
  });

  it("backfillPlaceholderNote fetches GET first and preserves idea, tagIds, chapterId, and createdTime", async () => {
    const recorded: HttpRequestOptions[] = [];
    const controller = makeController({
      async send(opts) {
        recorded.push(opts);
        if (opts.method === "GET") {
          return {
            status: 200,
            text: JSON.stringify({
              code: 200,
              data: {
                id: 500,
                bookId: 10,
                content: `[图片标注 · 第 3 页] ${PLACEHOLDER_MARKER}`,
                idea: "保留的手工想法",
                position: "p.3",
                chapterId: 7,
                tagIds: [11, 22],
                createdTime: 1700000000123,
                images: [],
              },
              msg: "ok",
            }),
          };
        }
        return {
          status: 200,
          text: JSON.stringify({
            code: 200,
            data: { id: 500, imageUrls: ["https://cdn/a.png"] },
            msg: "ok",
          }),
        };
      },
    });

    const client = new HttpXMNoteClient(controller);
    await client.backfillPlaceholderNote(500, ["https://cdn/a.png"], ["t-1"]);

    assert.equal(recorded.length, 2);
    assert.equal(recorded[0].method, "GET");
    assert.equal(recorded[1].method, "PUT");
    const putBody = JSON.parse(String(recorded[1].body));
    assert.equal(putBody.idea, "保留的手工想法");
    assert.equal(putBody.chapterId, 7);
    assert.deepEqual(putBody.tagIds, [11, 22]);
    assert.equal(putBody.createdTime, 1700000000123);
    assert.deepEqual(putBody.imageUrls, ["https://cdn/a.png"]);
    assert.deepEqual(putBody.uploadedTicketIds, ["t-1"]);
  });

  it("backfillPlaceholderNote refuses to overwrite non-placeholder notes", async () => {
    const controller = makeController({
      async send() {
        return {
          status: 200,
          text: JSON.stringify({
            code: 200,
            data: {
              id: 501,
              bookId: 10,
              content: "实体书 OCR 摘录原文",
              idea: "重要思考",
              images: [],
            },
            msg: "ok",
          }),
        };
      },
    });

    const client = new HttpXMNoteClient(controller);
    await assert.rejects(
      () => client.backfillPlaceholderNote(501, ["https://cdn/a.png"], ["t-1"]),
      ValidationError,
    );
  });

  it("P0-2/P0-3: uploadNoteImage sends RFC 7578 Uint8Array multipart with explicit Content-Type boundary", async () => {
    const captured: HttpRequestOptions[] = [];
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const controller = makeController({
      async send(opts) {
        captured.push(opts);
        return {
          status: 200,
          text: JSON.stringify({
            code: 200,
            data: { url: "https://cdn/up.png" },
            msg: "ok",
          }),
        };
      },
    });

    const client = new HttpXMNoteClient(controller);
    const result = await client.uploadNoteImage(
      "ticket-abc",
      pngBytes,
      "image/png",
      "annot.png",
    );
    assert.equal(result.url, "https://cdn/up.png");
    assert.equal(captured.length, 1);

    const req = captured[0];
    assert.ok(req.body instanceof Uint8Array);
    const contentType = req.headers?.["Content-Type"] ?? "";
    const boundaryMatch = contentType.match(
      /^multipart\/form-data; boundary=([^\s;]+)$/,
    );
    assert.ok(boundaryMatch, `Unexpected Content-Type: ${contentType}`);
    const boundary = boundaryMatch[1];

    const wireText = new TextDecoder("latin1").decode(req.body);
    assert.ok(wireText.includes(`--${boundary}\r\n`));
    assert.ok(
      wireText.includes(
        'Content-Disposition: form-data; name="ticketId"\r\n\r\nticket-abc\r\n',
      ),
    );
    assert.ok(
      wireText.includes(
        'Content-Disposition: form-data; name="file"; filename="annot.png"\r\nContent-Type: image/png\r\n\r\n',
      ),
    );
    assert.ok(wireText.endsWith(`\r\n--${boundary}--\r\n`));

    // Verify exact binary bytes survived untouched inside the multipart payload
    const headerBytes = new TextEncoder().encode(
      "Content-Type: image/png\r\n\r\n",
    );
    let startIdx = -1;
    for (let i = 0; i <= req.body.length - headerBytes.length; i++) {
      let match = true;
      for (let j = 0; j < headerBytes.length; j++) {
        if (req.body[i + j] !== headerBytes[j]) {
          match = false;
          break;
        }
      }
      if (match) {
        startIdx = i + headerBytes.length;
        break;
      }
    }
    assert.ok(startIdx > 0);
    assert.deepEqual(
      Array.from(req.body.slice(startIdx, startIdx + pngBytes.length)),
      Array.from(pngBytes),
    );

    // Direct helper sanity check with deterministic boundary
    const direct = encodeMultipartFormData({
      fields: [{ name: "ticketId", value: "t1" }],
      file: {
        name: "file",
        filename: 'a"b\r\n.png',
        mimeType: "image/png\r\nX-Injected: 1",
        bytes: new Uint8Array([1, 2, 3]),
      },
      boundary: "fixed-b",
    });
    const directText = new TextDecoder().decode(direct.body);
    assert.equal(direct.contentType, "multipart/form-data; boundary=fixed-b");
    assert.ok(directText.includes('filename="a_b.png"'));
    assert.ok(directText.includes("Content-Type: image/pngX-Injected: 1\r\n"));
    assert.ok(directText.endsWith("\r\n--fixed-b--\r\n"));
  });

  it("P1-6/P2-3: backfillPlaceholderNote reconciles via images array, normalizes tags[].id, and strips pending marker", async () => {
    const calls: HttpRequestOptions[] = [];
    const controller = makeController({
      async send(opts) {
        calls.push(opts);
        if (opts.endpoint === PRIMARY && opts.method === "GET") {
          return {
            status: 200,
            text: JSON.stringify({
              code: 200,
              data: {
                id: 502,
                bookId: 10,
                content: `[图片标注 · 第 9 页] ${PLACEHOLDER_MARKER}`,
                idea: "保留想法",
                position: "p.9",
                chapterId: 3,
                tags: [{ id: 10 }, { id: 20 }],
                createdTime: 1700000000000,
                images: [],
              },
              msg: "ok",
            }),
          };
        }
        if (opts.endpoint === PRIMARY && opts.method === "PUT") {
          throw new TransportError(
            "request_timeout",
            PRIMARY,
            "timeout after dispatch",
            { afterSend: true },
          );
        }
        // Fallback GET returns `images: [{ url }]` instead of `imageUrls`
        return {
          status: 200,
          text: JSON.stringify({
            code: 200,
            data: {
              id: 502,
              bookId: 10,
              content: "[图片标注 · 第 9 页]",
              images: [{ url: "https://cdn/reconciled.png" }],
            },
            msg: "ok",
          }),
        };
      },
    });

    const client = new HttpXMNoteClient(controller);
    const result = await client.backfillPlaceholderNote(
      502,
      ["https://cdn/reconciled.png"],
      ["t-9"],
    );
    assert.equal(result.id, 502);
    // Primary GET, Primary PUT (timeout), Fallback GET (reconciled -> NO replay PUT)
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.endpoint}`),
      [`GET ${PRIMARY}`, `PUT ${PRIMARY}`, `GET ${FALLBACK}`],
    );
    const putBody = JSON.parse(String(calls[1].body));
    assert.deepEqual(putBody.tagIds, [10, 20]);
    assert.equal(putBody.content, "[图片标注 · 第 9 页]");
    assert.ok(!String(putBody.content).includes(PLACEHOLDER_MARKER));
  });

  it("P1-7: converts single-endpoint offline and fallback reconciliation offline to DualEndpointOfflineError", async () => {
    const logger = new RedactedLogger({ sink: { write: () => undefined } });
    const singleController = new EndpointFailoverController({
      config: {
        primaryBaseUrl: PRIMARY,
        fallbackBaseUrl: "",
        accessCode: "abc12345",
        connectTimeoutMs: 1000,
        requestTimeoutMs: 2000,
        uploadTimeoutMs: 3000,
      },
      transport: {
        async send() {
          throw new TransportError("connection_refused", PRIMARY, "down");
        },
      },
      logger,
    });

    await assert.rejects(
      () =>
        singleController.requestJson({ method: "GET", path: "/api/v1/books" }),
      DualEndpointOfflineError,
    );

    const dualOfflineDuringReconcile = makeController({
      async send(opts) {
        if (opts.endpoint === PRIMARY) {
          throw new TransportError("request_timeout", PRIMARY, "timeout", {
            afterSend: true,
          });
        }
        throw new TransportError("connection_refused", FALLBACK, "down");
      },
    });

    await assert.rejects(
      () =>
        dualOfflineDuringReconcile.requestJson({
          method: "POST",
          path: "/api/v1/books",
          body: "{}",
          reconcileAfterWriteFailure: async (read) => read("/api/v1/books"),
        }),
      DualEndpointOfflineError,
    );
  });

  it("P1-8: classifies status===0 writes using xhr.channel.status nsresult", () => {
    for (const ns of [
      NS_ERROR_CONNECTION_REFUSED,
      NS_ERROR_UNKNOWN_HOST,
      NS_ERROR_PROXY_CONNECTION_REFUSED,
    ]) {
      const err = classifyStatusZeroTransportError({
        method: "POST",
        endpoint: PRIMARY,
        channelStatus: ns,
      });
      assert.equal(err.afterSend, false);
    }

    const unknownWrite = classifyStatusZeroTransportError({
      method: "POST",
      endpoint: PRIMARY,
      channelStatus: 0x804b000e, // NS_ERROR_NET_TIMEOUT
    });
    assert.equal(unknownWrite.afterSend, true);

    const missingChannelWrite = classifyStatusZeroTransportError({
      method: "PUT",
      endpoint: PRIMARY,
    });
    assert.equal(missingChannelWrite.afterSend, true);
  });

  it("normalizes groups[] DTOs across listBooksPage, listAllBooks, getBook, createBook, and patchBook", async () => {
    const rawBook = {
      id: 3,
      name: "实体书",
      groupId: null,
      groupIds: null,
      groups: [{ id: 2, name: "历史/实体藏书" }],
      sourceId: 1,
      type: 0,
      readStatus: 3,
    };
    const client = new HttpXMNoteClient(
      makeController({
        async send(opts) {
          if (opts.url.includes("/api/v1/books?")) {
            return {
              status: 200,
              text: JSON.stringify({
                code: 200,
                data: { list: [rawBook], total: 1, hasMore: false },
                msg: "ok",
              }),
            };
          }
          return {
            status: 200,
            text: JSON.stringify({ code: 200, data: rawBook, msg: "ok" }),
          };
        },
      }),
    );

    const assertNormalized = (book: {
      groups?: ReadonlyArray<{ id: number; name?: string }>;
      groupId?: number | null;
      groupName?: string;
    }) => {
      assert.deepEqual(book.groups, [{ id: 2, name: "历史/实体藏书" }]);
      assert.equal(book.groupId, 2);
      assert.equal(book.groupName, "历史/实体藏书");
    };

    const page = await client.listBooksPage(1, 10);
    assertNormalized(page.items[0]);

    const all = await client.listAllBooks(10);
    assertNormalized(all[0]);

    assertNormalized(await client.getBook(3));
    assertNormalized(await client.createBook({ name: "实体书", type: 0 }));
    assertNormalized(await client.patchBook(3, { type: 0 }));
  });

  it("batchMoveBooksToGroup reconciles against groups[] when groupId is null", async () => {
    for (const fallbackGroups of [
      [{ id: 1, name: "阅读" }],
      [
        { id: 3, name: "待评估/种草池" },
        { id: 1, name: "阅读" },
      ],
    ]) {
      const calls: string[] = [];
      const client = new HttpXMNoteClient(
        makeController({
          async send(opts) {
            calls.push(`${opts.method} ${opts.url}`);
            if (opts.endpoint === PRIMARY && opts.method === "POST") {
              throw new TransportError(
                "request_timeout",
                PRIMARY,
                "timeout after dispatch",
                { afterSend: true },
              );
            }
            return {
              status: 200,
              text: JSON.stringify({
                code: 200,
                data: {
                  id: 270,
                  name: "Book",
                  groupId: null,
                  groupIds: null,
                  groups: fallbackGroups,
                },
                msg: "ok",
              }),
            };
          },
        }),
      );

      const res = await client.batchMoveBooksToGroup({
        ids: [270],
        targetGroupId: 1,
        sourceGroupId: 3,
      });
      assert.deepEqual(res, { reconciled: true });
      assert.deepEqual(calls, [
        `POST ${PRIMARY}/api/v1/books/batch-move-to-group`,
        `GET ${FALLBACK}/api/v1/books/270`,
      ]);
    }

    // Target group absent in fallback GET -> replay POST once on fallback
    const replayCalls: string[] = [];
    const replayClient = new HttpXMNoteClient(
      makeController({
        async send(opts) {
          replayCalls.push(`${opts.method} ${opts.url}`);
          if (opts.endpoint === PRIMARY && opts.method === "POST") {
            throw new TransportError(
              "request_timeout",
              PRIMARY,
              "timeout after dispatch",
              { afterSend: true },
            );
          }
          if (opts.method === "GET") {
            return {
              status: 200,
              text: JSON.stringify({
                code: 200,
                data: {
                  id: 270,
                  name: "Book",
                  groupId: null,
                  groupIds: null,
                  groups: [{ id: 3, name: "待评估/种草池" }],
                },
                msg: "ok",
              }),
            };
          }
          return {
            status: 200,
            text: JSON.stringify({
              code: 200,
              data: { moved: 1 },
              msg: "ok",
            }),
          };
        },
      }),
    );

    const replayRes = await replayClient.batchMoveBooksToGroup({
      ids: [270],
      targetGroupId: 1,
      sourceGroupId: 3,
    });
    assert.deepEqual(replayRes, { moved: 1 });
    assert.deepEqual(replayCalls, [
      `POST ${PRIMARY}/api/v1/books/batch-move-to-group`,
      `GET ${FALLBACK}/api/v1/books/270`,
      `POST ${FALLBACK}/api/v1/books/batch-move-to-group`,
    ]);
  });
});
