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
import type {
  HttpRequestOptions,
  HttpTransport,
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
});
