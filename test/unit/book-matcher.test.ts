import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchBook } from "../../src/domain/book-matcher";
import type { XMNoteBook, ZoteroBookRecord } from "../../src/domain/models";

function makeZoteroBook(
  overrides: Partial<ZoteroBookRecord> = {},
): ZoteroBookRecord {
  return {
    id: 1,
    key: "BOOK0001",
    title: "Designing Data-Intensive Applications",
    authors: ["Martin Kleppmann"],
    translators: [],
    isbn: "978-1-4493-7332-0",
    publisher: "O'Reilly",
    pubDate: "2017",
    summary: "",
    numPages: 616,
    collections: ["Systems"],
    tags: [],
    attachments: [],
    notes: [],
    ...overrides,
  };
}

function makeRemoteBook(overrides: Partial<XMNoteBook> = {}): XMNoteBook {
  return {
    id: 101,
    name: "Designing Data-Intensive Applications",
    author: "Martin Kleppmann",
    isbn: "1449373321",
    type: 1,
    groupId: 1,
    ...overrides,
  };
}

describe("3-tier book matcher", () => {
  it("matches Tier 1 via ISBN-10 <-> ISBN-13 normalization", () => {
    const result = matchBook(makeZoteroBook(), [makeRemoteBook()]);
    assert.equal(result.status, "matched");
    assert.equal(result.tier, 1);
    assert.equal(result.book.id, 101);
  });

  it("halts as ambiguous when multiple remote books share the same ISBN", () => {
    const result = matchBook(makeZoteroBook(), [
      makeRemoteBook({ id: 101 }),
      makeRemoteBook({ id: 102 }),
    ]);
    assert.equal(result.status, "ambiguous");
    assert.equal(result.candidates.length, 2);
  });

  it("matches Tier 2 via normalized title and author when ISBN is absent", () => {
    const result = matchBook(
      makeZoteroBook({
        isbn: "",
        title: "《思考,快与慢》",
        authors: ["[美] 丹尼尔·卡尼曼 著"],
      }),
      [
        makeRemoteBook({
          id: 202,
          isbn: "",
          name: "思考，快与慢",
          author: "丹尼尔·卡尼曼",
        }),
      ],
    );
    assert.equal(result.status, "matched");
    assert.equal(result.tier, 2);
    assert.equal(result.book.id, 202);
  });

  it("halts as ambiguous on title-only match with differing author", () => {
    const result = matchBook(
      makeZoteroBook({ isbn: "", title: "人类简史", authors: ["赫拉利"] }),
      [
        makeRemoteBook({
          id: 303,
          isbn: "",
          name: "人类简史",
          author: "另一位作者",
        }),
      ],
    );
    assert.equal(result.status, "ambiguous");
    assert.equal(result.candidates.length, 1);
  });

  it("halts as ambiguous on fuzzy/main-title match instead of guess-merging", () => {
    const result = matchBook(
      makeZoteroBook({
        isbn: "",
        title: "深度学习: 原理与实践",
        authors: ["张三"],
      }),
      [
        makeRemoteBook({
          id: 404,
          isbn: "",
          name: "深度学习: 进阶指南",
          author: "李四",
        }),
      ],
    );
    assert.equal(result.status, "ambiguous");
    assert.equal(result.candidates[0].id, 404);
  });

  it("returns unmatched when neither ISBN nor title matches", () => {
    const result = matchBook(
      makeZoteroBook({ isbn: "9780134685991", title: "Effective Java" }),
      [makeRemoteBook({ id: 505, isbn: "9787111213826", name: "算法导论" })],
    );
    assert.equal(result.status, "unmatched");
  });
});
