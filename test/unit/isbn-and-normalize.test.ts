import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractAllNormalizedIsbns,
  formatIsbnForApi,
  isbn10ToIsbn13,
  isbn13ToIsbn10,
  isbnsMatch,
  isValidIsbn10,
  isValidIsbn13,
  normalizeIsbnTo13,
} from "../../src/domain/isbn";
import {
  diceBigramSimilarity,
  extractMainTitle,
  normalizeAuthor,
  normalizeCompactText,
  normalizeTitle,
  toHalfWidth,
  toSimplifiedCjk,
} from "../../src/domain/text-normalize";

describe("ISBN normalization", () => {
  it("validates ISBN-10 and ISBN-13 checksums", () => {
    assert.equal(isValidIsbn10("0-306-40615-2"), true);
    assert.equal(isValidIsbn10("0-306-40615-3"), false);
    assert.equal(isValidIsbn13("978-0-306-40615-7"), true);
    assert.equal(isValidIsbn13("978-0-306-40615-8"), false);
    assert.equal(isValidIsbn10("080442957X"), true);
  });

  it("converts between ISBN-10 and ISBN-13 bidirectionally", () => {
    assert.equal(isbn10ToIsbn13("0-306-40615-2"), "9780306406157");
    assert.equal(isbn13ToIsbn10("978-0-306-40615-7"), "0306406152");
    assert.equal(isbn13ToIsbn10("9791090636071"), null);
  });

  it("matches ISBN-10 against ISBN-13 and handles multi-ISBN fields", () => {
    assert.equal(isbnsMatch("0-306-40615-2", "978 0 306 40615 7"), true);
    assert.equal(isbnsMatch("9787111213826", "7-111-21382-3"), true);
    assert.equal(isbnsMatch("9780306406157", "9787111213826"), false);

    const extracted = extractAllNormalizedIsbns(
      "0-306-40615-2; 978-7-111-21382-6",
    );
    assert.deepEqual(extracted, ["9780306406157", "9787111213826"]);
    assert.equal(normalizeIsbnTo13("invalid"), null);
    assert.equal(formatIsbnForApi("0-306-40615-2"), "9780306406157");
  });
});

describe("Text normalization and similarity", () => {
  it("normalizes full-width characters, book title marks, traditional chars, and subtitles", () => {
    assert.equal(toHalfWidth("ＡＢＣ　１２３"), "ABC 123");
    assert.equal(
      normalizeTitle("《深度學習》——如何進行專注閱讀"),
      "深度学习: 如何进行专注阅读",
    );
    assert.equal(toSimplifiedCjk("歷史"), "历史");
    assert.equal(toSimplifiedCjk("閱讀"), "阅读");
    assert.equal(toSimplifiedCjk("體系"), "体系");
    assert.equal(toSimplifiedCjk("營銷"), "营销");
    assert.equal(toSimplifiedCjk("規則"), "规则");
    assert.equal(toSimplifiedCjk("邊緣"), "边缘");
    assert.equal(toSimplifiedCjk("擇優"), "择优");
    assert.equal(
      extractMainTitle("《思考，快与慢》：关于直觉与理性的经典"),
      "思考,快与慢",
    );
  });

  it("strips nationality prefixes and role suffixes from author names", () => {
    assert.equal(normalizeAuthor("[美] 丹尼尔·卡尼曼 著"), "丹尼尔 卡尼曼");
    assert.equal(normalizeAuthor("（日）東野圭吾 译"), "东野圭吾");
  });

  it("computes compact text and Dice bigram similarity", () => {
    assert.equal(
      normalizeCompactText("Hello, 世界！  Test。"),
      normalizeCompactText("hello世界test"),
    );
    assert.equal(diceBigramSimilarity("完全相同的句子", "完全相同的句子"), 1);
    const high = diceBigramSimilarity(
      "深度学习是一种通过多层神经网络来提取特征的机器学习方法",
      "深度学习是一种通过多层神经网络提取特征的机器学习方法",
    );
    assert.ok(high >= 0.88, `Expected >= 0.88, got ${high}`);
    assert.equal(diceBigramSimilarity("苹果", "香蕉"), 0);
  });
});
