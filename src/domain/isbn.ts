/**
 * Pure ISBN validation, normalization, and ISBN-10 <-> ISBN-13 conversion.
 */

export function stripIsbn(raw: string): string {
  return raw.replace(/[\s-]/g, "").toUpperCase();
}

export function isValidIsbn10(isbn: string): boolean {
  const cleaned = stripIsbn(isbn);
  if (!/^\d{9}[\dX]$/.test(cleaned)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    const ch = cleaned[i];
    const digit = ch === "X" ? 10 : Number(ch);
    sum += digit * (10 - i);
  }
  return sum % 11 === 0;
}

export function isValidIsbn13(isbn: string): boolean {
  const cleaned = stripIsbn(isbn);
  if (!/^\d{13}$/.test(cleaned)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(cleaned[i]) * (i % 2 === 0 ? 1 : 3);
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(cleaned[12]);
}

function computeIsbn13CheckDigit(first12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(first12[i]) * (i % 2 === 0 ? 1 : 3);
  }
  return String((10 - (sum % 10)) % 10);
}

function computeIsbn10CheckDigit(first9: string): string {
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    sum += Number(first9[i]) * (10 - i);
  }
  const rem = (11 - (sum % 11)) % 11;
  return rem === 10 ? "X" : String(rem);
}

export function isbn10ToIsbn13(isbn10: string): string | null {
  const cleaned = stripIsbn(isbn10);
  if (!isValidIsbn10(cleaned)) {
    return null;
  }
  const body = `978${cleaned.slice(0, 9)}`;
  return `${body}${computeIsbn13CheckDigit(body)}`;
}

export function isbn13ToIsbn10(isbn13: string): string | null {
  const cleaned = stripIsbn(isbn13);
  if (!isValidIsbn13(cleaned) || !cleaned.startsWith("978")) {
    return null;
  }
  const body = cleaned.slice(3, 12);
  return `${body}${computeIsbn10CheckDigit(body)}`;
}

export function normalizeIsbnTo13(raw: string): string | null {
  const cleaned = stripIsbn(raw);
  if (!cleaned) {
    return null;
  }
  if (isValidIsbn13(cleaned)) {
    return cleaned;
  }
  if (isValidIsbn10(cleaned)) {
    return isbn10ToIsbn13(cleaned);
  }
  return null;
}

/**
 * Zotero ISBN fields can contain multiple ISBNs separated by spaces, commas, or semicolons.
 */
export function extractAllNormalizedIsbns(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  const results = new Set<string>();
  const direct = normalizeIsbnTo13(raw);
  if (direct) {
    results.add(direct);
    return Array.from(results);
  }

  const tokens = raw.split(/[,;/|]+|\s{2,}/);
  for (const token of tokens) {
    const normalized = normalizeIsbnTo13(token);
    if (normalized) {
      results.add(normalized);
      continue;
    }
    const matches = token.match(
      /(?:97[89][\d\s-]{10,16}\d|[\d\s-]{9,15}[\dXx])/g,
    );
    if (matches) {
      for (const candidate of matches) {
        const parsed = normalizeIsbnTo13(candidate);
        if (parsed) {
          results.add(parsed);
        }
      }
    }
  }
  return Array.from(results);
}

export function isbnsMatch(
  leftRaw: string | undefined,
  rightRaw: string | undefined,
): boolean {
  const left = extractAllNormalizedIsbns(leftRaw);
  const right = extractAllNormalizedIsbns(rightRaw);
  if (left.length === 0 || right.length === 0) {
    return false;
  }
  const rightSet = new Set(right);
  return left.some((isbn) => rightSet.has(isbn));
}

export function formatIsbnForApi(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const normalized = extractAllNormalizedIsbns(raw);
  if (normalized.length > 0) {
    return normalized[0];
  }
  const stripped = stripIsbn(raw);
  return stripped || undefined;
}
