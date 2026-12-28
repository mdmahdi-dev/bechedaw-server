import { ObjectId } from "mongodb";
import type { Collection, Filter, IndexDescription, Sort } from "mongodb";
import { getDB } from "../config/database.js";
import type { AuthSession } from "../types/express.js";
import {
  LISTING_CATEGORIES,
  LISTING_CONDITIONS,
  LISTING_SORTS,
  LISTING_STATUSES,
  type CreateListingInput,
  type Listing,
  type ListingBrowseQuery,
  type ListingCategory,
  type ListingDocument,
  type ListingListQuery,
  type ListingSort,
  type ListingStatus,
  type UpdateListingInput,
} from "../types/listing.js";

const LISTING_COLLECTION = "listing";

/** 24 hex chars — stricter than `ObjectId.isValid`, which also accepts 12-byte strings. */
const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_SKIP = 100_000;
const MAX_PRICE = 1_000_000_000;
const MAX_IMAGES = 10;
const MAX_IMAGE_URL_LENGTH = 2048;
const MAX_SEARCH_LENGTH = 200;
const MAX_SEARCH_TERMS = 8;

/** Body keys a seller may change. Everything else (`sellerId`, `status`, `review*`) is never read. */
const UPDATABLE_FIELDS = [
  "title",
  "description",
  "category",
  "price",
  "condition",
  "location",
  "images",
] as const;

/**
 * Error that already knows the HTTP status the route should answer with.
 * Anything else that escapes the service is treated as unexpected and becomes
 * a 500 by the router's error handler.
 */
export class ListingError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ListingError";
    this.status = status;
  }
}

/**
 * Required indexes.
 *
 * The first one backs both the public approved-only browse and the admin
 * moderation queue; the second backs "my listings" and the ownership-scoped
 * updates/deletes; the third backs filtered public browsing by category.
 */
const LISTING_INDEXES: IndexDescription[] = [
  {
    name: "ix_listing_status_createdAt",
    key: { status: 1, createdAt: -1 },
  },
  {
    name: "ix_listing_sellerId_createdAt",
    key: { sellerId: 1, createdAt: -1 },
  },
  {
    name: "ix_listing_category_status_createdAt",
    key: { category: 1, status: 1, createdAt: -1 },
  },
  {
    // Serves the public price sorts: with `status` fixed to `approved`
    // (equality on the prefix), MongoDB can walk this index forwards for
    // price_asc and backwards for price_desc instead of blocking-sorting.
    name: "ix_listing_status_price",
    key: { status: 1, price: 1 },
  },
];

/**
 * Sort orders for the public browse. Each maps directly onto an index:
 * newest/oldest ride `ix_listing_status_createdAt`, price_asc/price_desc
 * ride `ix_listing_status_price` (direction flips are allowed because
 * `status` is always an equality filter).
 */
const SORT_SPECS: Record<ListingSort, Sort> = {
  newest: { createdAt: -1 },
  oldest: { createdAt: 1 },
  price_asc: { price: 1 },
  price_desc: { price: -1 },
};

/* ------------------------------------------------------------------ *
 * Collection + index setup
 * ------------------------------------------------------------------ */

function getCollection(): Collection<ListingDocument> {
  // Resolved lazily so importing this module never touches the DB before
  // `connectDB()` has run (mirrors `config/auth.ts`'s dynamic import).
  return getDB().collection<ListingDocument>(LISTING_COLLECTION);
}

/**
 * Creates every index this feature depends on and then verifies it really
 * exists. Throws on any failure so `index.ts` aborts startup — running without
 * these indexes would silently degrade the public browse and moderation queue.
 */
export async function ensureListingIndexes(): Promise<void> {
  try {
    const collection = getCollection();

    await collection.createIndexes(LISTING_INDEXES);

    const existing = new Set(
      (await collection.listIndexes().toArray()).map((index) => index.name)
    );
    const missing = LISTING_INDEXES.filter(
      (spec) => spec.name !== undefined && !existing.has(spec.name)
    );
    if (missing.length > 0) {
      throw new Error(
        `indexes were not created: ${missing
          .map((spec) => spec.name)
          .join(", ")}`
      );
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Unable to create required indexes on "${LISTING_COLLECTION}": ${reason}. ` +
        "Startup aborted so listing browse and moderation cannot degrade silently."
    );
  }

  console.log(`MongoDB indexes ensured on "${LISTING_COLLECTION}".`);
}

/* ------------------------------------------------------------------ *
 * Validation helpers (no schema library in this project)
 * ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asBody(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ListingError(400, "Request body must be a JSON object.");
  }
  return value;
}

function requiredText(
  value: unknown,
  label: string,
  min: number,
  max: number
): string {
  if (typeof value !== "string") {
    throw new ListingError(400, `${label} is required.`);
  }
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) {
    throw new ListingError(
      400,
      `${label} must be between ${min} and ${max} characters.`
    );
  }
  return trimmed;
}

function optionalText(
  value: unknown,
  label: string,
  max: number
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new ListingError(400, `${label} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > max) {
    throw new ListingError(400, `${label} must be at most ${max} characters.`);
  }
  return trimmed;
}

/** Required enum field (body): missing → "is required", unknown → "must be one of". */
function parseEnumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string
): T {
  if (value === undefined || value === null) {
    throw new ListingError(400, `${label} is required.`);
  }
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ListingError(400, `${label} must be one of: ${allowed.join(", ")}.`);
  }
  return value as T;
}

/** Optional enum field: absent → `undefined`, present-but-unknown → 400. */
function optionalEnumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string
): T | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ListingError(400, `${label} must be one of: ${allowed.join(", ")}.`);
  }
  return value as T;
}

/**
 * Price must be a finite number, rounded to whole cents, strictly positive
 * and capped. Numeric strings are rejected on purpose so "10,00" or "1e9"
 * can never reach the catalog.
 */
function parsePrice(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ListingError(400, "Price must be a number.");
  }
  const rounded = Math.round(value * 100) / 100;
  if (rounded <= 0) {
    throw new ListingError(400, "Price must be greater than 0.");
  }
  if (rounded > MAX_PRICE) {
    throw new ListingError(400, "Price must be at most 1000000000.");
  }
  return rounded;
}

function parseImageUrl(value: unknown, index: number): string {
  const label = `Image ${index + 1}`;
  if (typeof value !== "string") {
    throw new ListingError(400, `${label} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ListingError(400, `${label} must not be empty.`);
  }
  if (trimmed.length > MAX_IMAGE_URL_LENGTH) {
    throw new ListingError(
      400,
      `${label} must be at most ${MAX_IMAGE_URL_LENGTH} characters.`
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ListingError(400, `${label} must be a valid URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ListingError(400, `${label} must be an http(s) URL.`);
  }
  return trimmed;
}

function parseImages(value: unknown): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new ListingError(400, "Images must be an array.");
  }
  if (value.length > MAX_IMAGES) {
    throw new ListingError(
      400,
      `Images must contain at most ${MAX_IMAGES} entries.`
    );
  }
  return value.map((entry, index) => parseImageUrl(entry, index));
}

function parseListingId(value: unknown): ObjectId {
  if (typeof value !== "string" || !OBJECT_ID_PATTERN.test(value)) {
    throw new ListingError(400, "Invalid listing id.");
  }
  return new ObjectId(value);
}

function parseNonNegativeInt(
  value: unknown,
  label: string,
  fallback: number,
  max: number
): number {
  if (value === undefined || value === "") {
    return fallback;
  }
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new ListingError(400, `${label} must be a non-negative integer.`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed > max) {
    throw new ListingError(400, `${label} must be between 0 and ${max}.`);
  }
  return parsed;
}

/**
 * `limit` is 1..100 — `0` is rejected because MongoDB reads `.limit(0)` as
 * "no limit", which would turn pagination into an unbounded scan.
 */
function parseLimit(value: unknown): number {
  if (value === undefined || value === "") {
    return DEFAULT_LIMIT;
  }
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new ListingError(400, "limit must be a positive integer.");
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
    throw new ListingError(400, `limit must be between 1 and ${MAX_LIMIT}.`);
  }
  return parsed;
}

/** Escapes regex metacharacters so user input is always matched literally. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Validates the free-text search term: trimmed, bounded, whitespace-collapsed. */
function parseSearchTerm(value: unknown): string | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw new ListingError(400, "search must be a string.");
  }
  const collapsed = value.trim().replace(/\s+/g, " ");
  if (collapsed.length === 0) {
    return null;
  }
  if (collapsed.length > MAX_SEARCH_LENGTH) {
    throw new ListingError(
      400,
      `search must be at most ${MAX_SEARCH_LENGTH} characters.`
    );
  }
  if (collapsed.split(" ").length > MAX_SEARCH_TERMS) {
    throw new ListingError(
      400,
      `search must contain at most ${MAX_SEARCH_TERMS} terms.`
    );
  }
  return collapsed;
}

/** Optional price bound for the browse: non-negative, capped, cents-rounded. */
function parseOptionalPrice(value: unknown, label: string): number | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string" || !/^\d+(\.\d+)?$/.test(value)) {
    throw new ListingError(400, `${label} must be a non-negative number.`);
  }
  const rounded = Math.round(Number(value) * 100) / 100;
  if (rounded > MAX_PRICE) {
    throw new ListingError(400, `${label} must be at most 1000000000.`);
  }
  return rounded;
}

/** Optional location filter: raw text, later matched as an escaped substring. */
function parseLocationFilter(value: unknown): string | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw new ListingError(400, "location must be a string.");
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > 200) {
    throw new ListingError(400, "location must be at most 200 characters.");
  }
  return trimmed;
}

/**
 * Builds the insert payload from an explicit whitelist. Unknown keys in the
 * body (`sellerId`, `status`, `reviewedBy`, `_id`, …) simply never get read.
 */
function parseCreateInput(body: unknown): CreateListingInput {
  const source = asBody(body);
  return {
    title: requiredText(source.title, "Title", 3, 120),
    description: requiredText(source.description, "Description", 10, 5000),
    category: parseEnumValue(source.category, LISTING_CATEGORIES, "Category"),
    price: parsePrice(source.price),
    condition: parseEnumValue(source.condition, LISTING_CONDITIONS, "Condition"),
    location: requiredText(source.location, "Location", 2, 200),
    images: parseImages(source.images),
  };
}

/**
 * Builds a partial `$set` payload. Only keys literally present in the body
 * are validated and applied; a body with no recognised field is a 400 rather
 * than a silent no-op, so an accidental empty edit can never reset a listing.
 */
function parseUpdateInput(body: unknown): UpdateListingInput {
  const source = asBody(body);
  const updates: UpdateListingInput = {};

  if ("title" in source) {
    updates.title = requiredText(source.title, "Title", 3, 120);
  }
  if ("description" in source) {
    updates.description = requiredText(source.description, "Description", 10, 5000);
  }
  if ("category" in source) {
    updates.category = parseEnumValue(source.category, LISTING_CATEGORIES, "Category");
  }
  if ("price" in source) {
    updates.price = parsePrice(source.price);
  }
  if ("condition" in source) {
    updates.condition = parseEnumValue(source.condition, LISTING_CONDITIONS, "Condition");
  }
  if ("location" in source) {
    updates.location = requiredText(source.location, "Location", 2, 200);
  }
  if ("images" in source) {
    updates.images = parseImages(source.images);
  }

  if (Object.keys(updates).length === 0) {
    throw new ListingError(400, "Request contains no updatable fields.");
  }
  return updates;
}

function parseReviewNote(body: unknown): string | null {
  if (body === undefined || body === null) {
    return null;
  }
  return optionalText(asBody(body).reviewNote, "Review note", 1000);
}

/**
 * Optional optimistic-concurrency guard for approve/reject: the admin echoes
 * the `updatedAt` of the exact document it reviewed (or `expectedUpdatedAt`,
 * the canonical name), and the conditional update only matches while the
 * document still looks the way it did at review time.
 *
 * Used solely as a filter value — it is never written to the document.
 */
function parseExpectedUpdatedAt(body: unknown): Date | undefined {
  if (body === undefined || body === null) {
    return undefined;
  }
  const source = asBody(body);
  const raw = source.expectedUpdatedAt ?? source.updatedAt;
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const date =
    typeof raw === "string"
      ? new Date(raw)
      : typeof raw === "number"
        ? new Date(raw)
        : null;
  if (date === null || Number.isNaN(date.getTime())) {
    throw new ListingError(400, "expectedUpdatedAt must be a valid date.");
  }
  return date;
}

function parseMineQuery(query: unknown): ListingListQuery {
  const source = isRecord(query) ? query : {};

  const rawStatus = source.status;
  let status: ListingStatus | null = null;
  if (
    rawStatus !== undefined &&
    rawStatus !== null &&
    rawStatus !== ""
  ) {
    status = parseEnumValue(rawStatus, LISTING_STATUSES, "status");
  }

  return {
    status,
    limit: parseLimit(source.limit),
    skip: parseNonNegativeInt(source.skip, "skip", 0, MAX_SKIP),
  };
}

/** Admin queue: defaults to `pending` (the moderation queue). */
function parseAdminQuery(query: unknown): {
  status: ListingStatus;
  limit: number;
  skip: number;
} {
  const source = isRecord(query) ? query : {};

  const rawStatus = source.status;
  let status: ListingStatus = "pending";
  if (
    rawStatus !== undefined &&
    rawStatus !== null &&
    rawStatus !== ""
  ) {
    status = parseEnumValue(rawStatus, LISTING_STATUSES, "status");
  }

  return {
    status,
    limit: parseLimit(source.limit),
    skip: parseNonNegativeInt(source.skip, "skip", 0, MAX_SKIP),
  };
}

/**
 * Public browse query: search, filters, sort and pagination.
 *
 * Note that `status` is deliberately never read here — the public filter is
 * hard-coded to `approved` in `listPublic`, so no query parameter can widen
 * it. An empty query value means "not specified".
 */
function parseBrowseQuery(query: unknown): ListingBrowseQuery {
  const source = isRecord(query) ? query : {};

  const category =
    optionalEnumValue(
      source.category === "" ? undefined : source.category,
      LISTING_CATEGORIES,
      "category"
    ) ?? null;
  const condition =
    optionalEnumValue(
      source.condition === "" ? undefined : source.condition,
      LISTING_CONDITIONS,
      "condition"
    ) ?? null;
  const sort =
    optionalEnumValue(
      source.sort === "" ? undefined : source.sort,
      LISTING_SORTS,
      "sort"
    ) ?? "newest";

  const minPrice = parseOptionalPrice(source.minPrice, "minPrice");
  const maxPrice = parseOptionalPrice(source.maxPrice, "maxPrice");
  if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
    throw new ListingError(400, "minPrice must not be greater than maxPrice.");
  }

  return {
    search: parseSearchTerm(source.search),
    category,
    condition,
    minPrice,
    maxPrice,
    location: parseLocationFilter(source.location),
    sort,
    limit: parseLimit(source.limit),
    skip: parseNonNegativeInt(source.skip, "skip", 0, MAX_SKIP),
  };
}

/* ------------------------------------------------------------------ *
 * Mapping + error translation
 * ------------------------------------------------------------------ */

/**
 * Explicit field-by-field projection — the whitelist that prevents leaks.
 *
 * `includeReview` defaults to `false` (fail-safe): the public browse strips
 * the admin review trail (`reviewedBy` / `reviewedAt` / `reviewNote`), while
 * the owner's own list and the admin queue keep it.
 */
function toApi(
  document: ListingDocument,
  options: { includeReview?: boolean } = {}
): Listing {
  const includeReview = options.includeReview === true;
  return {
    id: document._id.toHexString(),
    sellerId: document.sellerId,
    title: document.title,
    description: document.description,
    category: document.category,
    price: document.price,
    condition: document.condition,
    location: document.location,
    images: [...document.images],
    status: document.status,
    reviewedBy: includeReview ? document.reviewedBy : null,
    reviewedAt: includeReview ? document.reviewedAt : null,
    reviewNote: includeReview ? document.reviewNote : null,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
  };
}

/**
 * The conditional update matched nothing, so the document exists in some
 * other state (or not at all) — say exactly why.
 */
async function reviewConflict(
  collection: Collection<ListingDocument>,
  objectId: ObjectId,
  expectedUpdatedAt: Date | undefined
): Promise<ListingError> {
  const existing = await collection.findOne({ _id: objectId });
  if (!existing) {
    return new ListingError(404, "Listing not found.");
  }
  if (existing.status === "approved") {
    return new ListingError(409, "This listing has already been approved.");
  }
  if (existing.status === "rejected") {
    return new ListingError(409, "This listing has already been rejected.");
  }
  // Still pending: only the `updatedAt` guard can have failed to match.
  if (expectedUpdatedAt !== undefined) {
    return new ListingError(
      409,
      "This listing has changed since it was reviewed. Please reload and try again."
    );
  }
  return new ListingError(
    409,
    "This listing is not pending and cannot be reviewed."
  );
}

/* ------------------------------------------------------------------ *
 * Writes (seller)
 * ------------------------------------------------------------------ */

/**
 * Creates a `pending` listing for the caller.
 *
 * `sellerId`, `status`, `review*` and timestamps all come from the verified
 * session or are hard-coded — never from the request body. There is no
 * uniqueness constraint on listings, so no duplicate-key handling is needed.
 */
export async function createListing(
  session: AuthSession,
  body: unknown
): Promise<Listing> {
  // Defense in depth: the route already gates on `requireRole("seller")`.
  if (session.user.role !== "seller") {
    throw new ListingError(
      403,
      "You do not have permission to access this resource."
    );
  }

  const input = parseCreateInput(body);
  const collection = getCollection();
  const now = new Date();

  const document: ListingDocument = {
    _id: new ObjectId(),
    sellerId: session.user.id,
    ...input,
    status: "pending",
    reviewedBy: null,
    reviewedAt: null,
    reviewNote: null,
    createdAt: now,
    updatedAt: now,
  };

  await collection.insertOne(document);
  return toApi(document, { includeReview: true });
}

/**
 * Edits one of the caller's listings and returns it to moderation.
 *
 * Ownership is enforced *inside* the query (`{_id, sellerId}`), so a seller
 * can never touch another seller's document and a non-existent id is
 * indistinguishable from someone else's (both 404 — no probing). Every edit
 * resets `status` to `pending` and clears the previous review trail, so the
 * public catalog never shows content that has not been re-approved.
 */
export async function updateListing(
  rawId: unknown,
  sellerId: string,
  body: unknown
): Promise<Listing> {
  const objectId = parseListingId(rawId);
  const updates = parseUpdateInput(body);
  const collection = getCollection();
  const now = new Date();

  const updated = await collection.findOneAndUpdate(
    { _id: objectId, sellerId },
    {
      $set: {
        ...updates,
        status: "pending",
        reviewedBy: null,
        reviewedAt: null,
        reviewNote: null,
        updatedAt: now,
      },
    },
    { returnDocument: "after" }
  );

  if (!updated) {
    // Missing id and "not my listing" are deliberately both 404.
    throw new ListingError(404, "Listing not found.");
  }

  return toApi(updated, { includeReview: true });
}

/** Deletes one of the caller's listings. Ownership lives in the filter. */
export async function deleteListing(
  rawId: unknown,
  sellerId: string
): Promise<void> {
  const objectId = parseListingId(rawId);
  const result = await getCollection().deleteOne({ _id: objectId, sellerId });

  if (result.deletedCount === 0) {
    throw new ListingError(404, "Listing not found.");
  }
}

/* ------------------------------------------------------------------ *
 * Reads (public)
 * ------------------------------------------------------------------ */

/**
 * Every search term must appear in the title or the description — AND
 * across terms, OR across the two fields. Terms are regex-escaped literals,
 * so user input can never inject a pattern or trigger catastrophic
 * backtracking.
 */
function buildSearchClauses(search: string): Filter<ListingDocument>[] {
  return search
    .split(" ")
    .filter((term) => term.length > 0)
    .map((term) => {
      const pattern = new RegExp(escapeRegExp(term), "i");
      const clause: Filter<ListingDocument> = {
        $or: [{ title: pattern }, { description: pattern }],
      };
      return clause;
    });
}

/**
 * Public catalog: approved listings only. The status filter is hard-coded
 * here — no query parameter can widen it — and the admin review trail is
 * stripped from the payload.
 *
 * Supports free-text search across title and description, category,
 * condition and location filters, a min/max price range, the four sort
 * orders and bounded `limit`/`skip` pagination.
 */
export async function listPublic(query: unknown): Promise<Listing[]> {
  const {
    search,
    category,
    condition,
    minPrice,
    maxPrice,
    location,
    sort,
    limit,
    skip,
  } = parseBrowseQuery(query);

  const filter: Filter<ListingDocument> = { status: "approved" };
  if (category !== null) {
    filter.category = category;
  }
  if (condition !== null) {
    filter.condition = condition;
  }
  if (minPrice !== null && maxPrice !== null) {
    filter.price = { $gte: minPrice, $lte: maxPrice };
  } else if (minPrice !== null) {
    filter.price = { $gte: minPrice };
  } else if (maxPrice !== null) {
    filter.price = { $lte: maxPrice };
  }
  if (location !== null) {
    // Case-insensitive substring match on the escaped literal.
    filter.location = new RegExp(escapeRegExp(location), "i");
  }
  if (search !== null) {
    filter.$and = buildSearchClauses(search);
  }

  const documents = await getCollection()
    .find(filter)
    .sort(SORT_SPECS[sort])
    .skip(skip)
    .limit(limit)
    .toArray();

  return documents.map((document) => toApi(document));
}

/** Public single listing: approved only, otherwise 404 (no probing). */
export async function getPublicById(rawId: unknown): Promise<Listing> {
  const objectId = parseListingId(rawId);
  const document = await getCollection().findOne({
    _id: objectId,
    status: "approved",
  });

  if (!document) {
    throw new ListingError(404, "Listing not found.");
  }

  return toApi(document);
}

/* ------------------------------------------------------------------ *
 * Reads (authenticated)
 * ------------------------------------------------------------------ */

/** The seller's own listings, newest first, with the review trail visible. */
export async function listMine(
  sellerId: string,
  query: unknown
): Promise<Listing[]> {
  const { status, limit, skip } = parseMineQuery(query);

  const filter: Filter<ListingDocument> = { sellerId };
  if (status !== null) {
    filter.status = status;
  }

  const documents = await getCollection()
    .find(filter)
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit)
    .toArray();

  return documents.map((document) => toApi(document, { includeReview: true }));
}

/** Admin moderation queue; defaults to `status=pending`. */
export async function listForAdmin(query: unknown): Promise<Listing[]> {
  const { status, limit, skip } = parseAdminQuery(query);

  const documents = await getCollection()
    .find({ status })
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit)
    .toArray();

  return documents.map((document) =>
    toApi(document, { includeReview: true })
  );
}

/** Admin-only single lookup, any status, review trail included. */
export async function getAdminById(rawId: unknown): Promise<Listing> {
  const objectId = parseListingId(rawId);
  const document = await getCollection().findOne({ _id: objectId });

  if (!document) {
    throw new ListingError(404, "Listing not found.");
  }

  return toApi(document, { includeReview: true });
}

/* ------------------------------------------------------------------ *
 * Writes (admin moderation)
 * ------------------------------------------------------------------ */

/**
 * Approves a pending listing.
 *
 * The conditional update filters on `status: "pending"` so a concurrent
 * reviewer always loses with 409, and — when the caller echoes the
 * `updatedAt` it reviewed — on that exact timestamp, so content that changed
 * after review can never be approved silently.
 */
export async function approveListing(
  rawId: unknown,
  adminUserId: string,
  body: unknown
): Promise<Listing> {
  const objectId = parseListingId(rawId);
  const reviewNote = parseReviewNote(body);
  const expectedUpdatedAt = parseExpectedUpdatedAt(body);
  const collection = getCollection();
  const now = new Date();

  const filter: Filter<ListingDocument> = { _id: objectId, status: "pending" };
  if (expectedUpdatedAt !== undefined) {
    filter.updatedAt = expectedUpdatedAt;
  }

  const approved = await collection.findOneAndUpdate(
    filter,
    {
      $set: {
        status: "approved",
        reviewedBy: adminUserId,
        reviewedAt: now,
        reviewNote,
        updatedAt: now,
      },
    },
    { returnDocument: "after" }
  );

  if (!approved) {
    throw await reviewConflict(collection, objectId, expectedUpdatedAt);
  }

  return toApi(approved, { includeReview: true });
}

/**
 * Rejects a pending listing. Filtering on `pending` is the whole guard; the
 * optional `updatedAt` check applies exactly as in {@link approveListing}.
 */
export async function rejectListing(
  rawId: unknown,
  adminUserId: string,
  body: unknown
): Promise<Listing> {
  const objectId = parseListingId(rawId);
  const reviewNote = parseReviewNote(body);
  const expectedUpdatedAt = parseExpectedUpdatedAt(body);
  const collection = getCollection();
  const now = new Date();

  const filter: Filter<ListingDocument> = { _id: objectId, status: "pending" };
  if (expectedUpdatedAt !== undefined) {
    filter.updatedAt = expectedUpdatedAt;
  }

  const rejected = await collection.findOneAndUpdate(
    filter,
    {
      $set: {
        status: "rejected",
        reviewedBy: adminUserId,
        reviewedAt: now,
        reviewNote,
        updatedAt: now,
      },
    },
    { returnDocument: "after" }
  );

  if (!rejected) {
    throw await reviewConflict(collection, objectId, expectedUpdatedAt);
  }

  return toApi(rejected, { includeReview: true });
}
