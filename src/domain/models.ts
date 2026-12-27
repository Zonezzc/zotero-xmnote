export const ACCESS_CODE_REGEX = /^[a-z0-9]{8,32}$/;

/**
 * 1 = wantRead, 2 = startReading, 3 = readDone, 4 = abandon, 5 = onHold
 */
export type XMNoteReadStatus = 1 | 2 | 3 | 4 | 5;

/**
 * 0 = Paper, 1 = Ebook
 */
export type XMNoteBookType = 0 | 1;

/**
 * 0 = Progress, 1 = Location, 2 = Page
 */
export type XMNotePositionUnit = 0 | 1 | 2;

export interface XMNoteAccessAuthInfo {
  enabled: boolean;
  headerName: string;
}

export interface XMNoteEnvelope<T> {
  code: number;
  data: T;
  msg: string;
}

export interface XMNoteGroup {
  id: number;
  name: string;
  [key: string]: unknown;
}

export interface XMNoteSource {
  id: number;
  name: string;
  [key: string]: unknown;
}

export interface XMNoteTag {
  id: number;
  name: string;
  type?: number;
  [key: string]: unknown;
}

export interface XMNoteChapter {
  id: number;
  bookId?: number;
  name: string;
  [key: string]: unknown;
}

export interface XMNoteBookGroupRef {
  id: number;
  name?: string;
}

export interface XMNoteBook {
  id: number;
  name: string;
  author?: string;
  translator?: string;
  coverSourceUrl?: string;
  isbn?: string;
  press?: string;
  pubDate?: string;
  summary?: string;
  authorIntro?: string;
  readStatus?: XMNoteReadStatus;
  score?: number;
  type?: XMNoteBookType;
  sourceId?: number;
  sourceName?: string;
  readStatusChangedTime?: number;
  positionUnit?: XMNotePositionUnit;
  readPosition?: number;
  totalPosition?: number;
  totalPagination?: number;
  wordCount?: number;
  groupId?: number | null;
  groupName?: string;
  groups?: ReadonlyArray<XMNoteBookGroupRef>;
  tagIds?: number[];
  purchaseDate?: string;
  price?: number;
  catalog?: string;
  [key: string]: unknown;
}

export interface XMNoteCreateBookRequest {
  name: string;
  author?: string;
  translator?: string;
  coverSourceUrl?: string;
  isbn?: string;
  press?: string;
  pubDate?: string;
  summary?: string;
  authorIntro?: string;
  readStatus?: XMNoteReadStatus;
  score?: number;
  type: XMNoteBookType;
  sourceId?: number;
  readStatusChangedTime?: number;
  positionUnit?: XMNotePositionUnit;
  readPosition?: number;
  totalPosition?: number;
  totalPagination?: number;
  wordCount?: number;
  groupId?: number;
  tagIds?: number[];
  purchaseDate?: string;
  price?: number;
  catalog?: string;
}

export interface XMNotePatchBookRequest {
  name?: string;
  author?: string;
  translator?: string;
  coverSourceUrl?: string;
  isbn?: string;
  press?: string;
  pubDate?: string;
  summary?: string;
  authorIntro?: string;
  readStatus?: XMNoteReadStatus;
  score?: number;
  type?: XMNoteBookType;
  sourceId?: number;
  readStatusChangedTime?: number;
  positionUnit?: XMNotePositionUnit;
  readPosition?: number;
  totalPosition?: number;
  totalPagination?: number;
  wordCount?: number;
  groupId?: number;
  tagIds?: number[];
  purchaseDate?: string;
  price?: number;
  catalog?: string;
}

export interface XMNoteBatchUpdateBooksRequest {
  ids: number[];
  readStatus?: XMNoteReadStatus;
  readStatusChangedTime?: number;
  sourceId?: number;
}

export interface XMNoteBatchMoveBooksRequest {
  ids: number[];
  targetGroupId: number;
  sourceGroupId?: number;
}

export interface XMNoteBatchSetBookTagsRequest {
  ids: number[];
  tagIds: number[];
  mode: "append";
}

export interface XMNoteNote {
  id: number;
  bookId: number;
  content?: string;
  idea?: string;
  position?: string;
  chapterId?: number;
  tagIds?: number[];
  tags?: Array<{ id?: number; name?: string; [key: string]: unknown }>;
  imageUrls?: string[];
  images?: Array<string | { url?: string; [key: string]: unknown }>;
  createdTime?: number;
  [key: string]: unknown;
}

export interface XMNoteCreateNoteRequest {
  bookId: number;
  content?: string;
  idea?: string;
  position?: string;
  chapterId?: number;
  tagIds?: number[];
  imageUrls?: string[];
  uploadedTicketIds?: string[];
  createdTime: number;
}

export interface XMNoteUpdateNoteRequest {
  content?: string;
  idea?: string;
  position?: string;
  chapterId?: number;
  tagIds?: number[];
  imageUrls?: string[];
  uploadedTicketIds?: string[];
  createdTime?: number;
}

export interface UploadTicket {
  ticketId: string;
}

export interface UploadedImage {
  url: string;
  expiresAt?: string | number;
}

export type ZoteroAnnotationType =
  | "highlight"
  | "underline"
  | "note"
  | "text"
  | "image"
  | "ink";

export type ZoteroAttachmentFormat = "pdf" | "epub";

export interface ZoteroAnnotationRecord {
  id: number;
  key: string;
  attachmentId: number;
  attachmentKey: string;
  attachmentFormat: ZoteroAttachmentFormat;
  type: ZoteroAnnotationType;
  text: string;
  comment: string;
  pageLabel: string;
  /**
   * Human-readable display position sent to XMNote (never includes raw epubcfi).
   */
  displayPosition: string;
  /**
   * Normalized position fingerprint used for dedup (includes isolated PDF rect or epubcfi).
   */
  positionFingerprint: string;
  dateAddedMs: number;
  tags: string[];
  color?: string;
  /**
   * Optional raw host annotation reference for runtime cache lookup.
   */
  rawAnnotation?: unknown;
  rawAttachment?: unknown;
}

export interface ZoteroItemNoteRecord {
  id: number;
  key: string;
  text: string;
  dateAddedMs: number;
  tags: string[];
}

export interface ZoteroAttachmentRecord {
  id: number;
  key: string;
  format: ZoteroAttachmentFormat;
  annotations: ZoteroAnnotationRecord[];
  rawAttachment?: unknown;
}

export interface ZoteroBookRecord {
  id: number;
  key: string;
  title: string;
  authors: string[];
  translators: string[];
  isbn: string;
  publisher: string;
  pubDate: string;
  summary: string;
  numPages: number | null;
  collections: string[];
  tags: string[];
  attachments: ZoteroAttachmentRecord[];
  notes: ZoteroItemNoteRecord[];
}

export interface XMNotePluginPrefs {
  primaryBaseUrl: string;
  fallbackBaseUrl: string;
  accessCode: string;
  connectTimeoutMs: number;
  requestTimeoutMs: number;
  uploadTimeoutMs: number;
  bypassProxyForEndpoints: boolean;
  defaultGroupId: number;
  defaultGroupName: string;
  defaultSourceId: number;
  defaultSourceName: string;
  wishlistGroupNames: string[];
  wishlistSourceNames: string[];
  protectedPhysicalGroupNames: string[];
  collectionGroupMap: Record<string, number>;
  migrationNoticeShown: boolean;
}

export const DEFAULT_PREFS: XMNotePluginPrefs = {
  primaryBaseUrl: "",
  fallbackBaseUrl: "",
  accessCode: "",
  connectTimeoutMs: 4000,
  requestTimeoutMs: 20000,
  uploadTimeoutMs: 30000,
  bypassProxyForEndpoints: true,
  defaultGroupId: 0,
  defaultGroupName: "阅读",
  defaultSourceId: 0,
  defaultSourceName: "Zotero",
  wishlistGroupNames: ["待评估/种草池"],
  wishlistSourceNames: ["未拥有/种草"],
  protectedPhysicalGroupNames: ["历史/实体藏书"],
  collectionGroupMap: {},
  migrationNoticeShown: false,
};

export interface ServerSnapshot {
  books: XMNoteBook[];
  groups: XMNoteGroup[];
  sources: XMNoteSource[];
  tags: XMNoteTag[];
  notesByBookId: Record<number, XMNoteNote[]>;
}

export type SyncMode = "batch" | "single-manual";

export interface ImageBinaryPayload {
  bytes: Uint8Array;
  mimeType: string;
  filename: string;
  source: "cache" | "rendered-local" | "manual-download";
}

export interface NoteSyncCandidate {
  kind: "annotation" | "item-note";
  sourceKey: string;
  annotationType: ZoteroAnnotationType | "item-note";
  content: string;
  idea: string;
  displayPosition: string;
  positionFingerprint: string;
  pageLabel: string;
  createdTime: number;
  tags: string[];
  isVisual: boolean;
  isPlaceholder: boolean;
  imagePayload?: ImageBinaryPayload;
  pendingImageReason?: string;
}

export type DedupLayer = "exact" | "time-window" | "ocr-bigram" | "visual";

export type NoteSyncAction =
  | {
      kind: "create";
      candidate: NoteSyncCandidate;
    }
  | {
      kind: "create-placeholder";
      candidate: NoteSyncCandidate;
      reason: string;
    }
  | {
      kind: "backfill-image";
      candidate: NoteSyncCandidate;
      targetNoteId: number;
      remoteNote: XMNoteNote;
    }
  | {
      kind: "skip-duplicate";
      candidate: NoteSyncCandidate;
      matchedNoteId: number;
      layer: DedupLayer;
      reason: string;
    };

export type BookPlanActionKind =
  | "create-book"
  | "promote-wishlist"
  | "append-physical"
  | "append-existing"
  | "ambiguous";

export interface BookSyncPlan {
  zoteroBook: ZoteroBookRecord;
  action: BookPlanActionKind;
  matchTier?: 1 | 2;
  remoteBook?: XMNoteBook;
  ambiguousCandidates?: XMNoteBook[];
  reason: string;
  createPayload?: XMNoteCreateBookRequest;
  patchPayload?: XMNotePatchBookRequest;
  moveToGroup?: {
    targetGroupId: number;
    sourceGroupId?: number;
  };
  notes: NoteSyncAction[];
}

export interface SyncPlan {
  mode: SyncMode;
  activeEndpoint: string;
  books: BookSyncPlan[];
  booksToCreate: BookSyncPlan[];
  booksToPromote: BookSyncPlan[];
  physicalBooksAppended: BookSyncPlan[];
  existingBooksAppended: BookSyncPlan[];
  ambiguousBooks: BookSyncPlan[];
  notesToCreate: Array<{ bookKey: string; action: NoteSyncAction }>;
  notesSkippedDuplicate: Array<{ bookKey: string; action: NoteSyncAction }>;
  imagesToBackfill: Array<{ bookKey: string; action: NoteSyncAction }>;
  pendingImagePlaceholders: Array<{ bookKey: string; action: NoteSyncAction }>;
}

export interface SyncExecutionError {
  itemKey: string;
  stage: string;
  message: string;
  code?: number;
}

export interface SyncExecutionReport {
  status: "completed" | "cancelled" | "offline" | "partial";
  activeEndpoint?: string;
  createdBooks: number;
  promotedBooks: number;
  createdNotes: number;
  createdPlaceholders: number;
  backfilledImages: number;
  skippedDuplicates: number;
  ambiguousBooks: number;
  queuedOfflineKeys: string[];
  imageQuotaCircuitBroken: boolean;
  warnings: string[];
  errors: SyncExecutionError[];
}
