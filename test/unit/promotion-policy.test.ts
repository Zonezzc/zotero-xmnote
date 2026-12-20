import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchBook } from "../../src/domain/book-matcher";
import {
  DEFAULT_PREFS,
  type ServerSnapshot,
  type XMNotePluginPrefs,
  type ZoteroBookRecord,
} from "../../src/domain/models";
import {
  computeMonotonicReadStatus,
  resolveBookAction,
} from "../../src/domain/promotion-policy";

function makeSnapshot(): ServerSnapshot {
  return {
    groups: [
      { id: 1, name: "阅读" },
      { id: 2, name: "历史/实体藏书" },
      { id: 3, name: "待评估/种草池" },
      { id: 9, name: "技术专架" },
    ],
    sources: [
      { id: 29, name: "Zotero" },
      { id: 30, name: "未拥有/种草" },
      { id: 12, name: "实体购入" },
    ],
    tags: [],
    books: [],
    notesByBookId: {},
  };
}

function makeBook(overrides: Partial<ZoteroBookRecord> = {}): ZoteroBookRecord {
  return {
    id: 1,
    key: "ZK000001",
    title: "测试书籍",
    authors: ["作者甲"],
    translators: ["译者乙"],
    isbn: "978-7-111-21382-6",
    publisher: "机械工业出版社",
    pubDate: "2024",
    summary: "来自 Zotero 的摘要",
    numPages: 420,
    collections: ["未映射分类"],
    tags: [],
    attachments: [],
    notes: [],
    ...overrides,
  };
}

describe("Promotion policy & physical library protection", () => {
  it("never downgrades readDone (3), abandon (4), or onHold (5)", () => {
    assert.equal(computeMonotonicReadStatus(undefined), 2);
    assert.equal(computeMonotonicReadStatus(1), 2);
    assert.equal(computeMonotonicReadStatus(2), undefined);
    assert.equal(computeMonotonicReadStatus(3), undefined);
    assert.equal(computeMonotonicReadStatus(4), undefined);
    assert.equal(computeMonotonicReadStatus(5), undefined);
  });

  it("promotes wishlist book (by group), fills ONLY empty fields, preserves readDone=3", () => {
    const snapshot = makeSnapshot();
    const remote = {
      id: 77,
      name: "测试书籍",
      author: "已存在作者",
      isbn: "9787111213826",
      press: "",
      summary: "",
      type: 0 as const,
      groupId: 3,
      sourceId: 30,
      readStatus: 3 as const,
    };
    const book = makeBook();
    const match = matchBook(book, [remote]);
    const decision = resolveBookAction({
      zoteroBook: book,
      match,
      snapshot,
      prefs: DEFAULT_PREFS,
      nowMs: 1700000000000,
    });

    assert.equal(decision.action, "promote-wishlist");
    assert.equal(decision.patchPayload?.author, undefined);
    assert.equal(decision.patchPayload?.press, "机械工业出版社");
    assert.equal(decision.patchPayload?.summary, "来自 Zotero 的摘要");
    assert.equal(decision.patchPayload?.type, 1);
    assert.equal(decision.patchPayload?.sourceId, 29);
    assert.equal(decision.patchPayload?.readStatus, undefined);
    assert.deepEqual(decision.moveToGroup, {
      targetGroupId: 1,
      sourceGroupId: 3,
    });
  });

  it("promotes wishlist book matched by source name and promotes wantRead (1 -> 2)", () => {
    const snapshot = makeSnapshot();
    const remote = {
      id: 78,
      name: "测试书籍",
      isbn: "9787111213826",
      type: 0 as const,
      groupId: 1,
      sourceId: 30,
      readStatus: 1 as const,
    };
    const book = makeBook();
    const match = matchBook(book, [remote]);
    const decision = resolveBookAction({
      zoteroBook: book,
      match,
      snapshot,
      prefs: DEFAULT_PREFS,
      nowMs: 1700000000000,
    });

    assert.equal(decision.action, "promote-wishlist");
    assert.equal(decision.patchPayload?.readStatus, 2);
    assert.equal(decision.patchPayload?.sourceId, 29);
    assert.equal(decision.moveToGroup, undefined);
  });

  it("preserves protected physical library books untouched", () => {
    const snapshot = makeSnapshot();
    const remote = {
      id: 88,
      name: "测试书籍",
      isbn: "9787111213826",
      type: 0 as const,
      groupId: 2,
      sourceId: 12,
      readStatus: 3 as const,
    };
    const book = makeBook();
    const match = matchBook(book, [remote]);
    const decision = resolveBookAction({
      zoteroBook: book,
      match,
      snapshot,
      prefs: DEFAULT_PREFS,
    });

    assert.equal(decision.action, "append-physical");
    assert.equal(decision.patchPayload, undefined);
    assert.equal(decision.moveToGroup, undefined);
    assert.equal(decision.remoteBook?.id, 88);
  });

  it("creates new book using explicit collectionGroupMap without blind collections[0] fallback", () => {
    const snapshot = makeSnapshot();
    const prefs: XMNotePluginPrefs = {
      ...DEFAULT_PREFS,
      collectionGroupMap: {
        系统工程: 9,
      },
    };

    const unmapped = resolveBookAction({
      zoteroBook: makeBook({ collections: ["技术专架"] }),
      match: { status: "unmatched" },
      snapshot,
      prefs,
    });
    assert.equal(unmapped.action, "create-book");
    // Even though collection name equals a group name, without explicit map it uses defaultGroupId (1)
    assert.equal(unmapped.createPayload?.groupId, 1);
    assert.equal(unmapped.createPayload?.sourceId, 29);
    assert.equal(unmapped.createPayload?.type, 1);

    const mapped = resolveBookAction({
      zoteroBook: makeBook({ collections: ["其他", "系统工程"] }),
      match: { status: "unmatched" },
      snapshot,
      prefs,
    });
    assert.equal(mapped.action, "create-book");
    assert.equal(mapped.createPayload?.groupId, 9);
  });
});
