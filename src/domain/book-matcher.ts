import { isbnsMatch } from "./isbn";
import type { XMNoteBook, ZoteroBookRecord } from "./models";
import {
  diceBigramSimilarity,
  extractMainTitle,
  normalizeTitle,
  splitAuthors,
} from "./text-normalize";

export type BookMatchResult =
  | {
      status: "matched";
      tier: 1 | 2;
      book: XMNoteBook;
      reason: string;
    }
  | {
      status: "unmatched";
    }
  | {
      status: "ambiguous";
      candidates: XMNoteBook[];
      reason: string;
    };

function authorsOverlap(
  zoteroAuthors: string[],
  remoteAuthor: string | undefined,
): boolean {
  const left = splitAuthors(zoteroAuthors);
  const right = splitAuthors(remoteAuthor);
  if (left.length === 0 || right.length === 0) {
    return false;
  }
  const rightSet = new Set(right);
  return left.some((author) => {
    if (rightSet.has(author)) {
      return true;
    }
    const leftCompact = author.replace(/\s+/g, "");
    return right.some((candidate) => {
      const rightCompact = candidate.replace(/\s+/g, "");
      if (leftCompact === rightCompact) {
        return true;
      }
      if (leftCompact.length >= 4 && rightCompact.length >= 4) {
        return (
          leftCompact.includes(rightCompact) ||
          rightCompact.includes(leftCompact)
        );
      }
      return false;
    });
  });
}

/**
 * 3-tier book matcher:
 * - Tier 1: exact normalized ISBN-10/13 match.
 * - Tier 2: exact normalized title + author match.
 * - Tier 3: multiple candidates or fuzzy/title-only match halts as `ambiguous`.
 */
export function matchBook(
  zoteroBook: ZoteroBookRecord,
  remoteBooks: XMNoteBook[],
): BookMatchResult {
  // Tier 1: ISBN exact match
  if (zoteroBook.isbn.trim().length > 0) {
    const isbnMatches = remoteBooks.filter((remote) =>
      isbnsMatch(zoteroBook.isbn, remote.isbn),
    );
    if (isbnMatches.length === 1) {
      return {
        status: "matched",
        tier: 1,
        book: isbnMatches[0],
        reason: "exact normalized ISBN match",
      };
    }
    if (isbnMatches.length > 1) {
      return {
        status: "ambiguous",
        candidates: isbnMatches,
        reason: `multiple remote books (${isbnMatches.length}) matched ISBN`,
      };
    }
  }

  const targetTitle = normalizeTitle(zoteroBook.title);
  if (!targetTitle) {
    return { status: "unmatched" };
  }

  // Tier 2: exact normalized title + author match
  const exactTitleMatches = remoteBooks.filter(
    (remote) => normalizeTitle(remote.name) === targetTitle,
  );
  if (exactTitleMatches.length > 0) {
    const titleAndAuthorMatches = exactTitleMatches.filter((remote) =>
      authorsOverlap(zoteroBook.authors, remote.author),
    );
    if (titleAndAuthorMatches.length === 1) {
      return {
        status: "matched",
        tier: 2,
        book: titleAndAuthorMatches[0],
        reason: "exact normalized title and author match",
      };
    }
    if (titleAndAuthorMatches.length > 1) {
      return {
        status: "ambiguous",
        candidates: titleAndAuthorMatches,
        reason: `multiple remote books (${titleAndAuthorMatches.length}) matched title and author`,
      };
    }

    // Tier 3: title-only match (missing or differing author) -> halt for manual review
    return {
      status: "ambiguous",
      candidates: exactTitleMatches,
      reason:
        "title matched existing book(s) without matching author; manual confirmation required",
    };
  }

  // Tier 3: main-title match or high fuzzy title similarity -> halt for manual review
  const targetMainTitle = extractMainTitle(zoteroBook.title);
  const fuzzyCandidates = remoteBooks.filter((remote) => {
    const remoteMain = extractMainTitle(remote.name);
    if (
      targetMainTitle.length >= 2 &&
      remoteMain.length >= 2 &&
      targetMainTitle === remoteMain
    ) {
      return true;
    }
    const remoteNorm = normalizeTitle(remote.name);
    if (targetTitle.length >= 4 && remoteNorm.length >= 4) {
      return diceBigramSimilarity(targetTitle, remoteNorm) >= 0.8;
    }
    return false;
  });

  if (fuzzyCandidates.length > 0) {
    return {
      status: "ambiguous",
      candidates: fuzzyCandidates,
      reason: `fuzzy title candidate(s) (${fuzzyCandidates.length}) found; manual confirmation required`,
    };
  }

  return { status: "unmatched" };
}
