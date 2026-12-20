import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PLACEHOLDER_MARKER } from "../../src/domain/image-policy";
import type { NoteSyncCandidate, XMNoteNote } from "../../src/domain/models";
import { classifyNoteCandidate } from "../../src/domain/note-dedup";

function makeTextCandidate(
  overrides: Partial<NoteSyncCandidate> = {},
): NoteSyncCandidate {
  return {
    kind: "annotation",
    sourceKey: "ANN0001",
    annotationType: "highlight",
    content: "这是来自 PDF 的一条重要高亮摘录内容",
    idea: "",
    displayPosition: "p.12",
    positionFingerprint: "pdf:11:10,20,30,40",
    pageLabel: "12",
    createdTime: 1700000000000,
    tags: [],
    isVisual: false,
    isPlaceholder: false,
    ...overrides,
  };
}

describe("3-layer zero-pollution note deduplication", () => {
  it("Layer 1: skips exact normalized text duplicates ignoring punctuation/whitespace", () => {
    const remote: XMNoteNote[] = [
      {
        id: 1,
        bookId: 10,
        content: "这是来自 PDF 的一条重要高亮摘录内容。",
        createdTime: 1600000000000,
      },
    ];
    const action = classifyNoteCandidate(makeTextCandidate(), remote);
    assert.equal(action.kind, "skip-duplicate");
    assert.equal(action.layer, "exact");
  });

  it("Layer 2: protects manually polished notes within 2000ms timestamp window", () => {
    const remote: XMNoteNote[] = [
      {
        id: 2,
        bookId: 10,
        content: "用户已经在纸间里润色改写了这段完全不同的句子表述",
        position: "p.12",
        createdTime: 1700000001500, // +1500ms within 2000ms window
      },
    ];
    const action = classifyNoteCandidate(makeTextCandidate(), remote);
    assert.equal(action.kind, "skip-duplicate");
    assert.equal(action.layer, "time-window");
  });

  it("Layer 2: does NOT match outside the 2000ms window when text differs", () => {
    const remote: XMNoteNote[] = [
      {
        id: 3,
        bookId: 10,
        content: "完全不同的另一段历史读书笔记",
        position: "p.12",
        createdTime: 1700000005000, // +5000ms outside window
      },
    ];
    const action = classifyNoteCandidate(makeTextCandidate(), remote);
    assert.equal(action.kind, "create");
  });

  it("Layer 3: OCR bigram guard skips near-duplicate physical-book excerpts (>=15 chars, Dice >= 0.88)", () => {
    const remote: XMNoteNote[] = [
      {
        id: 4,
        bookId: 10,
        content: "计算机程序的构造和解释强调抽象机制对控制复杂系统的决定性作用",
        createdTime: 1500000000000,
      },
    ];
    const candidate = makeTextCandidate({
      content: "计算机程序的构造和解释强调抽象机制对控制复杂系统的决定作用",
      createdTime: 1800000000000,
      pageLabel: "99",
      displayPosition: "p.99",
    });
    const action = classifyNoteCandidate(candidate, remote);
    assert.equal(action.kind, "skip-duplicate");
    assert.equal(action.layer, "ocr-bigram");
  });

  it("deduplicates visual notes by timestamp + position and backfills own empty placeholder only", () => {
    const placeholderRemote: XMNoteNote = {
      id: 50,
      bookId: 10,
      content: `[图片标注 · 第 8 页] ${PLACEHOLDER_MARKER}`,
      idea: "我的手工想法",
      position: "p.8",
      createdTime: 1700000000800,
      images: [],
    };
    const visualReady = makeTextCandidate({
      annotationType: "image",
      isVisual: true,
      content: "",
      pageLabel: "8",
      displayPosition: "p.8",
      positionFingerprint: "pdf:7:1,2,3,4",
      imagePayload: {
        bytes: new Uint8Array([1, 2, 3]),
        mimeType: "image/png",
        filename: "ann.png",
        source: "cache",
      },
    });
    const backfillAction = classifyNoteCandidate(visualReady, [
      placeholderRemote,
    ]);
    assert.equal(backfillAction.kind, "backfill-image");
    assert.equal(backfillAction.targetNoteId, 50);

    // If remote already has an image or is not our placeholder, skip instead of overwriting
    const alreadyHasImage: XMNoteNote = {
      ...placeholderRemote,
      imageUrls: ["https://cdn.example/img.png"],
    };
    const skipAction = classifyNoteCandidate(visualReady, [alreadyHasImage]);
    assert.equal(skipAction.kind, "skip-duplicate");
    assert.equal(skipAction.layer, "visual");
  });
});
