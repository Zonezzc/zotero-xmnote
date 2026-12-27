import { bookHasGroupId, normalizeRemoteBook } from "../domain/book-groups";
import { BusinessCodeError, ValidationError } from "../domain/errors";
import {
  extractRemoteImageUrls,
  isOwnPlaceholderNote,
  stripPendingImageMarker,
} from "../domain/image-policy";
import { isbnsMatch } from "../domain/isbn";
import type {
  UploadedImage,
  UploadTicket,
  XMNoteAccessAuthInfo,
  XMNoteBatchMoveBooksRequest,
  XMNoteBatchSetBookTagsRequest,
  XMNoteBatchUpdateBooksRequest,
  XMNoteBook,
  XMNoteChapter,
  XMNoteCreateBookRequest,
  XMNoteCreateNoteRequest,
  XMNoteGroup,
  XMNoteNote,
  XMNotePatchBookRequest,
  XMNoteSource,
  XMNoteTag,
  XMNoteUpdateNoteRequest,
} from "../domain/models";
import { normalizeCompactText, normalizeTitle } from "../domain/text-normalize";
import type { EndpointFailoverController } from "./endpoint-failover";
import { encodeMultipartFormData } from "./http-transport";

export interface PaginatedResult<T> {
  items: T[];
  total?: number;
  hasMore: boolean;
}

function unwrapListPayload<T>(
  raw: unknown,
  page: number,
  pageSize: number,
): PaginatedResult<T> {
  if (Array.isArray(raw)) {
    return {
      items: raw as T[],
      hasMore: raw.length >= pageSize,
    };
  }
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    const listCandidate =
      (Array.isArray(record.list) && record.list) ||
      (Array.isArray(record.items) && record.items) ||
      (Array.isArray(record.records) && record.records) ||
      (Array.isArray(record.rows) && record.rows) ||
      [];
    const items = listCandidate as T[];
    const total =
      typeof record.total === "number"
        ? record.total
        : typeof record.totalCount === "number"
          ? record.totalCount
          : undefined;
    const hasMore =
      typeof record.hasMore === "boolean"
        ? record.hasMore
        : total !== undefined
          ? page * pageSize < total
          : items.length >= pageSize;
    return { items, total, hasMore };
  }
  return { items: [], hasMore: false };
}

/**
 * Compile-time zero-destruction XMNote Web API v1 client interface.
 * Intentionally omits all removal endpoints and methods.
 */
export interface XMNoteClient {
  getAccessAuth(): Promise<{ endpoint: string; auth: XMNoteAccessAuthInfo }>;
  listBooksPage(
    page: number,
    pageSize: number,
    keyword?: string,
  ): Promise<PaginatedResult<XMNoteBook>>;
  listAllBooks(pageSize?: number): Promise<XMNoteBook[]>;
  getBook(bookId: number): Promise<XMNoteBook>;
  createBook(payload: XMNoteCreateBookRequest): Promise<XMNoteBook>;
  patchBook(
    bookId: number,
    payload: XMNotePatchBookRequest,
  ): Promise<XMNoteBook>;
  batchUpdateBooks(payload: XMNoteBatchUpdateBooksRequest): Promise<unknown>;
  batchMoveBooksToGroup(payload: XMNoteBatchMoveBooksRequest): Promise<unknown>;
  batchSetBookTags(payload: XMNoteBatchSetBookTagsRequest): Promise<unknown>;
  listGroups(): Promise<XMNoteGroup[]>;
  createGroup(name: string): Promise<XMNoteGroup>;
  listSources(): Promise<XMNoteSource[]>;
  createSource(name: string): Promise<XMNoteSource>;
  listTags(type?: number): Promise<XMNoteTag[]>;
  createTag(name: string, type: number): Promise<XMNoteTag>;
  listChapters(bookId: number): Promise<XMNoteChapter[]>;
  createChapter(bookId: number, name: string): Promise<XMNoteChapter>;
  listAllBookNotes(bookId: number, pageSize?: number): Promise<XMNoteNote[]>;
  getNote(noteId: number): Promise<XMNoteNote>;
  createNote(payload: XMNoteCreateNoteRequest): Promise<XMNoteNote>;
  backfillPlaceholderNote(
    noteId: number,
    imageUrls: string[],
    uploadedTicketIds: string[],
  ): Promise<XMNoteNote>;
  reserveUploadTickets(count: number): Promise<UploadTicket[]>;
  uploadNoteImage(
    ticketId: string,
    fileBytes: Uint8Array,
    mimeType: string,
    filename: string,
  ): Promise<UploadedImage>;
  releaseUploadTickets(ticketIds: string[]): Promise<void>;
}

export class HttpXMNoteClient implements XMNoteClient {
  private readonly failover: EndpointFailoverController;

  constructor(failover: EndpointFailoverController) {
    this.failover = failover;
  }

  public async getAccessAuth(): Promise<{
    endpoint: string;
    auth: XMNoteAccessAuthInfo;
  }> {
    return this.failover.probeAndSelectEndpoint();
  }

  public async listBooksPage(
    page: number,
    pageSize: number,
    keyword?: string,
  ): Promise<PaginatedResult<XMNoteBook>> {
    const params = new URLSearchParams({
      page: String(page),
      pageSize: String(pageSize),
    });
    if (keyword && keyword.trim()) {
      params.set("keyword", keyword.trim());
    }
    const raw = await this.failover.requestJson<unknown>({
      method: "GET",
      path: `/api/v1/books?${params.toString()}`,
    });
    const pageResult = unwrapListPayload<XMNoteBook>(raw, page, pageSize);
    return {
      ...pageResult,
      items: pageResult.items.map(normalizeRemoteBook),
    };
  }

  public async listAllBooks(pageSize = 200): Promise<XMNoteBook[]> {
    const all: XMNoteBook[] = [];
    for (let page = 1; page <= 200; page++) {
      const result = await this.listBooksPage(page, pageSize);
      all.push(...result.items);
      if (!result.hasMore || result.items.length === 0) {
        break;
      }
    }
    return all;
  }

  public async getBook(bookId: number): Promise<XMNoteBook> {
    const book = await this.failover.requestJson<XMNoteBook>({
      method: "GET",
      path: `/api/v1/books/${bookId}`,
    });
    return normalizeRemoteBook(book);
  }

  public async createBook(
    payload: XMNoteCreateBookRequest,
  ): Promise<XMNoteBook> {
    const book = await this.failover.requestJson<XMNoteBook>({
      method: "POST",
      path: "/api/v1/books",
      body: JSON.stringify(payload),
      operationName: "createBook",
      reconcileAfterWriteFailure: async (readFromFallback) => {
        const keyword = payload.isbn || payload.name;
        const params = new URLSearchParams({
          page: "1",
          pageSize: "50",
          keyword,
        });
        const raw = await readFromFallback<unknown>(
          `/api/v1/books?${params.toString()}`,
        );
        const candidates = unwrapListPayload<XMNoteBook>(raw, 1, 50).items;
        const targetTitle = normalizeTitle(payload.name);
        const found = candidates.find((candidate) => {
          if (payload.isbn && isbnsMatch(payload.isbn, candidate.isbn)) {
            return true;
          }
          return normalizeTitle(candidate.name) === targetTitle;
        });
        return found ? normalizeRemoteBook(found) : undefined;
      },
    });
    return normalizeRemoteBook(book);
  }

  public async patchBook(
    bookId: number,
    payload: XMNotePatchBookRequest,
  ): Promise<XMNoteBook> {
    const book = await this.failover.requestJson<XMNoteBook>({
      method: "PATCH",
      path: `/api/v1/books/${bookId}`,
      body: JSON.stringify(payload),
      operationName: `patchBook:${bookId}`,
      reconcileAfterWriteFailure: async (readFromFallback) => {
        const latest = normalizeRemoteBook(
          await readFromFallback<XMNoteBook>(`/api/v1/books/${bookId}`),
        );
        const typeMatches =
          payload.type === undefined || latest.type === payload.type;
        const sourceMatches =
          payload.sourceId === undefined ||
          latest.sourceId === payload.sourceId;
        const statusMatches =
          payload.readStatus === undefined ||
          latest.readStatus === payload.readStatus;
        if (typeMatches && sourceMatches && statusMatches) {
          return latest;
        }
        return undefined;
      },
    });
    return normalizeRemoteBook(book);
  }

  public async batchUpdateBooks(
    payload: XMNoteBatchUpdateBooksRequest,
  ): Promise<unknown> {
    return this.failover.requestJson<unknown>({
      method: "POST",
      path: "/api/v1/books/batch-update",
      body: JSON.stringify(payload),
      operationName: "batchUpdateBooks",
    });
  }

  public async batchMoveBooksToGroup(
    payload: XMNoteBatchMoveBooksRequest,
  ): Promise<unknown> {
    return this.failover.requestJson<unknown>({
      method: "POST",
      path: "/api/v1/books/batch-move-to-group",
      body: JSON.stringify(payload),
      operationName: "batchMoveBooksToGroup",
      reconcileAfterWriteFailure: async (readFromFallback) => {
        for (const id of payload.ids) {
          const book = normalizeRemoteBook(
            await readFromFallback<XMNoteBook>(`/api/v1/books/${id}`),
          );
          if (!bookHasGroupId(book, payload.targetGroupId)) {
            return undefined;
          }
        }
        return { reconciled: true };
      },
    });
  }

  public async batchSetBookTags(
    payload: XMNoteBatchSetBookTagsRequest,
  ): Promise<unknown> {
    return this.failover.requestJson<unknown>({
      method: "POST",
      path: "/api/v1/books/batch-set-tags",
      body: JSON.stringify(payload),
      operationName: "batchSetBookTags",
    });
  }

  public async listGroups(): Promise<XMNoteGroup[]> {
    const raw = await this.failover.requestJson<unknown>({
      method: "GET",
      path: "/api/v1/groups?page=1&pageSize=100",
    });
    return unwrapListPayload<XMNoteGroup>(raw, 1, 100).items;
  }

  public async createGroup(name: string): Promise<XMNoteGroup> {
    return this.failover.requestJson<XMNoteGroup>({
      method: "POST",
      path: "/api/v1/groups",
      body: JSON.stringify({ name }),
      operationName: "createGroup",
      reconcileAfterWriteFailure: async (readFromFallback) => {
        const raw = await readFromFallback<unknown>(
          "/api/v1/groups?page=1&pageSize=100",
        );
        const target = name.trim().toLowerCase();
        return unwrapListPayload<XMNoteGroup>(raw, 1, 100).items.find(
          (g) => g.name.trim().toLowerCase() === target,
        );
      },
    });
  }

  public async listSources(): Promise<XMNoteSource[]> {
    const raw = await this.failover.requestJson<unknown>({
      method: "GET",
      path: "/api/v1/sources?showAll=true",
    });
    return unwrapListPayload<XMNoteSource>(raw, 1, 500).items;
  }

  public async createSource(name: string): Promise<XMNoteSource> {
    return this.failover.requestJson<XMNoteSource>({
      method: "POST",
      path: "/api/v1/sources",
      body: JSON.stringify({ name }),
      operationName: "createSource",
      reconcileAfterWriteFailure: async (readFromFallback) => {
        const raw = await readFromFallback<unknown>(
          "/api/v1/sources?showAll=true",
        );
        const target = name.trim().toLowerCase();
        return unwrapListPayload<XMNoteSource>(raw, 1, 500).items.find(
          (s) => s.name.trim().toLowerCase() === target,
        );
      },
    });
  }

  public async listTags(type?: number): Promise<XMNoteTag[]> {
    const query = type !== undefined ? `?type=${encodeURIComponent(type)}` : "";
    const raw = await this.failover.requestJson<unknown>({
      method: "GET",
      path: `/api/v1/tags${query}`,
    });
    return unwrapListPayload<XMNoteTag>(raw, 1, 500).items;
  }

  public async createTag(name: string, type: number): Promise<XMNoteTag> {
    return this.failover.requestJson<XMNoteTag>({
      method: "POST",
      path: "/api/v1/tags",
      body: JSON.stringify({ name, type }),
      operationName: "createTag",
      reconcileAfterWriteFailure: async (readFromFallback) => {
        const raw = await readFromFallback<unknown>(
          `/api/v1/tags?type=${encodeURIComponent(type)}`,
        );
        const target = name.trim().toLowerCase();
        return unwrapListPayload<XMNoteTag>(raw, 1, 500).items.find(
          (t) => t.name.trim().toLowerCase() === target,
        );
      },
    });
  }

  public async listChapters(bookId: number): Promise<XMNoteChapter[]> {
    const raw = await this.failover.requestJson<unknown>({
      method: "GET",
      path: `/api/v1/books/${bookId}/chapters`,
    });
    return unwrapListPayload<XMNoteChapter>(raw, 1, 500).items;
  }

  public async createChapter(
    bookId: number,
    name: string,
  ): Promise<XMNoteChapter> {
    return this.failover.requestJson<XMNoteChapter>({
      method: "POST",
      path: `/api/v1/books/${bookId}/chapters`,
      body: JSON.stringify({ name }),
      operationName: `createChapter:${bookId}`,
    });
  }

  public async listAllBookNotes(
    bookId: number,
    pageSize = 200,
  ): Promise<XMNoteNote[]> {
    const all: XMNoteNote[] = [];
    for (let page = 1; page <= 200; page++) {
      const path = `/api/v1/books/${bookId}/notes?page=${page}&pageSize=${pageSize}&chapterId=0&tagId=0&sortBy=create_time&sortOrder=desc`;
      const raw = await this.failover.requestJson<unknown>({
        method: "GET",
        path,
      });
      const result = unwrapListPayload<XMNoteNote>(raw, page, pageSize);
      all.push(...result.items);
      if (!result.hasMore || result.items.length === 0) {
        break;
      }
    }
    return all;
  }

  public async getNote(noteId: number): Promise<XMNoteNote> {
    return this.failover.requestJson<XMNoteNote>({
      method: "GET",
      path: `/api/v1/notes/${noteId}`,
    });
  }

  public async createNote(
    payload: XMNoteCreateNoteRequest,
  ): Promise<XMNoteNote> {
    return this.failover.requestJson<XMNoteNote>({
      method: "POST",
      path: "/api/v1/notes",
      body: JSON.stringify(payload),
      operationName: `createNote:${payload.bookId}`,
      reconcileAfterWriteFailure: async (readFromFallback) => {
        const path = `/api/v1/books/${payload.bookId}/notes?page=1&pageSize=200&chapterId=0&tagId=0&sortBy=create_time&sortOrder=desc`;
        const raw = await readFromFallback<unknown>(path);
        const notes = unwrapListPayload<XMNoteNote>(raw, 1, 200).items;
        const targetContent = normalizeCompactText(payload.content);
        return notes.find((note) => {
          const timeClose =
            typeof note.createdTime === "number" &&
            Math.abs(note.createdTime - payload.createdTime) <= 2000;
          if (!timeClose) {
            return false;
          }
          if (targetContent) {
            return normalizeCompactText(note.content) === targetContent;
          }
          return true;
        });
      },
    });
  }

  /**
   * Controlled PUT strictly limited to backfilling images onto an existing
   * placeholder note created by this plugin. Fetches latest server copy first
   * and preserves user-edited idea, tagIds, chapterId, position, and createdTime.
   */
  public async backfillPlaceholderNote(
    noteId: number,
    imageUrls: string[],
    uploadedTicketIds: string[],
  ): Promise<XMNoteNote> {
    const latest = await this.getNote(noteId);
    if (!isOwnPlaceholderNote(latest)) {
      throw new ValidationError(
        `Refusing PUT /api/v1/notes/${noteId}: target is not an empty placeholder note owned by this plugin`,
      );
    }

    const normalizedTagIds = Array.isArray(latest.tagIds)
      ? latest.tagIds
      : Array.isArray(latest.tags)
        ? latest.tags
            .map((t) => t?.id)
            .filter((id): id is number => typeof id === "number")
        : undefined;

    const updatePayload: XMNoteUpdateNoteRequest = {
      content: stripPendingImageMarker(latest.content),
      idea: latest.idea,
      position: latest.position,
      chapterId: latest.chapterId,
      tagIds: normalizedTagIds,
      imageUrls,
      uploadedTicketIds,
      createdTime: latest.createdTime,
    };

    return this.failover.requestJson<XMNoteNote>({
      method: "PUT",
      path: `/api/v1/notes/${noteId}`,
      body: JSON.stringify(updatePayload),
      operationName: `backfillPlaceholderNote:${noteId}`,
      reconcileAfterWriteFailure: async (readFromFallback) => {
        const current = await readFromFallback<XMNoteNote>(
          `/api/v1/notes/${noteId}`,
        );
        if (extractRemoteImageUrls(current).length > 0) {
          return current;
        }
        return undefined;
      },
    });
  }

  public async reserveUploadTickets(count: number): Promise<UploadTicket[]> {
    if (count <= 0) {
      return [];
    }
    const data = await this.failover.requestJson<{ tickets?: UploadTicket[] }>({
      method: "POST",
      path: "/api/v1/note-images/upload-tickets",
      body: JSON.stringify({ count }),
      operationName: "reserveUploadTickets",
    });
    if (!Array.isArray(data?.tickets) || data.tickets.length < count) {
      throw new BusinessCodeError(
        -1,
        "Server returned fewer upload tickets than requested",
        200,
        this.failover.getActiveEndpoint() ?? "",
      );
    }
    return data.tickets;
  }

  public async uploadNoteImage(
    ticketId: string,
    fileBytes: Uint8Array,
    mimeType: string,
    filename: string,
  ): Promise<UploadedImage> {
    const encoded = encodeMultipartFormData({
      fields: [{ name: "ticketId", value: ticketId }],
      file: {
        name: "file",
        filename,
        mimeType,
        bytes: fileBytes,
      },
    });

    return this.failover.requestJson<UploadedImage>({
      method: "POST",
      path: "/api/v1/note-images/upload",
      headers: {
        "Content-Type": encoded.contentType,
      },
      body: encoded.body,
      timeoutMs: this.failover.getUploadTimeoutMs(),
      operationName: "uploadNoteImage",
    });
  }

  public async releaseUploadTickets(ticketIds: string[]): Promise<void> {
    const unique = Array.from(new Set(ticketIds.filter((id) => id.trim())));
    if (unique.length === 0) {
      return;
    }
    await this.failover.requestJson<unknown>({
      method: "POST",
      path: "/api/v1/note-images/upload-tickets/release",
      body: JSON.stringify({ ticketIds: unique }),
      operationName: "releaseUploadTickets",
    });
  }
}
