import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeRemoteBook } from "../../src/domain/book-groups";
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

  it("classifies real XMNote physical DTO with groupId: null and groups[] as append-physical", () => {
    const snapshot = makeSnapshot();
    const rawRemote = {
      id: 3,
      name: "测试书籍",
      isbn: "9787111213826",
      groupId: null,
      groupIds: null,
      groups: [{ id: 2, name: "历史/实体藏书" }],
      sourceId: 1,
      type: 0 as const,
      readStatus: 3 as const,
    };
    const normalized = normalizeRemoteBook(rawRemote);
    assert.deepEqual(normalized.groups, [{ id: 2, name: "历史/实体藏书" }]);
    assert.equal(normalized.groupId, 2);
    assert.equal(normalized.groupName, "历史/实体藏书");

    const book = makeBook();
    for (const candidate of [normalized, rawRemote]) {
      const match = matchBook(book, [candidate]);
      const decision = resolveBookAction({
        zoteroBook: book,
        match,
        snapshot,
        prefs: DEFAULT_PREFS,
      });
      assert.equal(decision.action, "append-physical");
      assert.equal(decision.patchPayload, undefined);
      assert.equal(decision.moveToGroup, undefined);
      assert.equal(decision.remoteBook?.id, 3);
    }
  });

  it("promotes real XMNote wishlist DTO with groupId: null and groups[] using sourceGroupId", () => {
    const snapshot = makeSnapshot();
    const remote = normalizeRemoteBook({
      id: 270,
      name: "测试书籍",
      isbn: "9787111213826",
      groupId: null,
      groupIds: null,
      groups: [{ id: 3, name: "待评估/种草池" }],
      sourceId: 30,
      type: 0 as const,
      readStatus: 1 as const,
    });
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
    assert.equal(decision.patchPayload?.type, 1);
    assert.equal(decision.patchPayload?.readStatus, 2);
    assert.equal(decision.patchPayload?.sourceId, 29);
    assert.deepEqual(decision.moveToGroup, {
      targetGroupId: 1,
      sourceGroupId: 3,
    });
  });

  it("promotes wishlist matched solely by groups[] even with non-wishlist sourceId", () => {
    const snapshot = makeSnapshot();
    const remote = normalizeRemoteBook({
      id: 271,
      name: "测试书籍",
      isbn: "9787111213826",
      groupId: null,
      groupIds: null,
      groups: [{ id: 3, name: "待评估/种草池" }],
      sourceId: 1,
      type: 0 as const,
      readStatus: 1 as const,
    });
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
    assert.equal(decision.patchPayload?.type, 1);
    assert.equal(decision.patchPayload?.readStatus, 2);
    assert.equal(decision.patchPayload?.sourceId, 29);
    assert.deepEqual(decision.moveToGroup, {
      targetGroupId: 1,
      sourceGroupId: 3,
    });
  });

  it("gives protected physical group strict precedence over wishlist group and source in multi-group books", () => {
    const snapshot = makeSnapshot();
    const book = makeBook();

    const withNames = {
      id: 272,
      name: "测试书籍",
      isbn: "9787111213826",
      groupId: null,
      groupIds: null,
      groups: [
        { id: 3, name: "待评估/种草池" },
        { id: 2, name: "历史/实体藏书" },
      ],
      sourceId: 30,
      type: 0 as const,
      readStatus: 1 as const,
    };
    const withIdOnlyLookup = {
      ...withNames,
      id: 273,
      groups: [{ id: 3, name: "待评估/种草池" }, { id: 2 }],
    };

    for (const remote of [withNames, withIdOnlyLookup]) {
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
    }
  });

  it("skips moveToGroup when target reading group is in groups[] and omits sourceGroupId for ungrouped wishlist", () => {
    const snapshot = makeSnapshot();
    const book = makeBook();

    const alreadyReading = normalizeRemoteBook({
      id: 274,
      name: "测试书籍",
      isbn: "9787111213826",
      groupId: null,
      groups: [{ id: 1, name: "阅读" }],
      sourceId: 30,
      type: 0 as const,
      readStatus: 1 as const,
    });
    const decisionSingle = resolveBookAction({
      zoteroBook: book,
      match: matchBook(book, [alreadyReading]),
      snapshot,
      prefs: DEFAULT_PREFS,
      nowMs: 1700000000000,
    });
    assert.equal(decisionSingle.action, "promote-wishlist");
    assert.equal(decisionSingle.patchPayload?.type, 1);
    assert.equal(decisionSingle.patchPayload?.sourceId, 29);
    assert.equal(decisionSingle.moveToGroup, undefined);

    const alreadyReadingMulti = normalizeRemoteBook({
      id: 275,
      name: "测试书籍",
      isbn: "9787111213826",
      groupId: null,
      groups: [
        { id: 9, name: "技术专架" },
        { id: 1, name: "阅读" },
      ],
      sourceId: 30,
      type: 0 as const,
      readStatus: 1 as const,
    });
    const decisionMulti = resolveBookAction({
      zoteroBook: book,
      match: matchBook(book, [alreadyReadingMulti]),
      snapshot,
      prefs: DEFAULT_PREFS,
      nowMs: 1700000000000,
    });
    assert.equal(decisionMulti.action, "promote-wishlist");
    assert.equal(decisionMulti.patchPayload?.type, 1);
    assert.equal(decisionMulti.moveToGroup, undefined);

    const ungroupedWishlist = normalizeRemoteBook({
      id: 276,
      name: "测试书籍",
      isbn: "9787111213826",
      groupId: null,
      groups: [],
      sourceId: 30,
      type: 0 as const,
      readStatus: 1 as const,
    });
    const decisionUngrouped = resolveBookAction({
      zoteroBook: book,
      match: matchBook(book, [ungroupedWishlist]),
      snapshot,
      prefs: DEFAULT_PREFS,
      nowMs: 1700000000000,
    });
    assert.equal(decisionUngrouped.action, "promote-wishlist");
    assert.deepEqual(decisionUngrouped.moveToGroup, { targetGroupId: 1 });
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        decisionUngrouped.moveToGroup,
        "sourceGroupId",
      ),
      false,
    );
  });
});
