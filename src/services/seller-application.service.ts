import { ObjectId } from "mongodb";
import type { Collection, IndexDescription } from "mongodb";
import { getDB } from "../config/database.js";
import type { AuthSession } from "../types/express.js";
import {
  SELLER_APPLICATION_STATUSES,
  type CreateSellerApplicationInput,
  type SellerApplication,
  type SellerApplicationDocument,
  type SellerApplicationListQuery,
  type SellerApplicationStatus,
} from "../types/seller-application.js";

const APPLICATION_COLLECTION = "sellerApplication";
/** Better Auth's own user collection (see `get-tables.mjs`: `modelName: "user"`). */
const USER_COLLECTION = "user";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PATTERN = /^\+?[0-9\s\-()]{7,20}$/;
/** 24 hex chars — stricter than `ObjectId.isValid`, which also accepts 12-byte strings. */
const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_SKIP = 100_000;

/**
 * Error that already knows the HTTP status the route should answer with.
 * Anything else that escapes the service is treated as unexpected and becomes
 * a 500 by the router's error handler.
 */
export class SellerApplicationError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "SellerApplicationError";
    this.status = status;
  }
}

/**
 * Required indexes.
 *
 * The first one is the hard guarantee behind "one pending application per
 * user": unique + partial on `status: "pending"` so a rejected applicant can
 * re-apply while two concurrent submissions can never both land.
 */
const APPLICATION_INDEXES: IndexDescription[] = [
  {
    name: "uq_seller_application_userId_pending",
    key: { userId: 1 },
    unique: true,
    partialFilterExpression: { status: "pending" },
  },
  {
    name: "ix_seller_application_status_createdAt",
    key: { status: 1, createdAt: -1 },
  },
  {
    name: "ix_seller_application_userId_createdAt",
    key: { userId: 1, createdAt: -1 },
  },
];

/* ------------------------------------------------------------------ *
 * Collection + index setup
 * ------------------------------------------------------------------ */

function getCollection(): Collection<SellerApplicationDocument> {
  // Resolved lazily so importing this module never touches the DB before
  // `connectDB()` has run (mirrors `config/auth.ts`'s dynamic import).
  return getDB().collection<SellerApplicationDocument>(APPLICATION_COLLECTION);
}

/**
 * Creates every index this feature depends on and then verifies it really
 * exists. Throws on any failure so `index.ts` aborts startup — running without
 * the unique partial index would silently allow duplicate pending applications.
 */
export async function ensureSellerApplicationIndexes(): Promise<void> {
  try {
    const collection = getCollection();

    await collection.createIndexes(APPLICATION_INDEXES);

    const existing = new Set(
      (await collection.listIndexes().toArray()).map((index) => index.name)
    );
    const missing = APPLICATION_INDEXES.filter(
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
      `Unable to create required indexes on "${APPLICATION_COLLECTION}": ${reason}. ` +
        "Startup aborted so duplicate pending applications cannot occur.",
      { cause: error }
    );
  }

  console.log(`MongoDB indexes ensured on "${APPLICATION_COLLECTION}".`);
}

/* ------------------------------------------------------------------ *
 * Validation helpers (no schema library in this project)
 * ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asBody(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new SellerApplicationError(400, "Request body must be a JSON object.");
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
    throw new SellerApplicationError(400, `${label} is required.`);
  }
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) {
    throw new SellerApplicationError(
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
    throw new SellerApplicationError(400, `${label} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > max) {
    throw new SellerApplicationError(
      400,
      `${label} must be at most ${max} characters.`
    );
  }
  return trimmed;
}

function optionalEmail(value: unknown, label: string): string | null {
  const text = optionalText(value, label, 254);
  if (text !== null && !EMAIL_PATTERN.test(text)) {
    throw new SellerApplicationError(
      400,
      `${label} must be a valid email address.`
    );
  }
  return text;
}

function optionalPhone(value: unknown, label: string): string | null {
  const text = optionalText(value, label, 20);
  if (text !== null && !PHONE_PATTERN.test(text)) {
    throw new SellerApplicationError(
      400,
      `${label} must be a valid phone number.`
    );
  }
  return text;
}

function isStatus(value: string): value is SellerApplicationStatus {
  return SELLER_APPLICATION_STATUSES.some((status) => status === value);
}

function parseApplicationId(value: unknown): ObjectId {
  if (typeof value !== "string" || !OBJECT_ID_PATTERN.test(value)) {
    throw new SellerApplicationError(400, "Invalid seller application id.");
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
    throw new SellerApplicationError(
      400,
      `${label} must be a non-negative integer.`
    );
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed > max) {
    throw new SellerApplicationError(
      400,
      `${label} must be between 0 and ${max}.`
    );
  }
  return parsed;
}

/**
 * Builds the insert payload from an explicit whitelist. Unknown keys in the
 * body (`status`, `userId`, `role`, `reviewedBy`, …) simply never get read.
 */
function parseCreateInput(body: unknown): CreateSellerApplicationInput {
  const source = asBody(body);
  return {
    storeName: requiredText(source.storeName, "Store name", 3, 100),
    businessDescription: requiredText(
      source.businessDescription,
      "Business description",
      10,
      2000
    ),
    contactEmail: optionalEmail(source.contactEmail, "Contact email"),
    phone: optionalPhone(source.phone, "Phone"),
    reason: optionalText(source.reason, "Reason", 1000),
  };
}

function parseReviewNote(body: unknown): string | null {
  if (body === undefined || body === null) {
    return null;
  }
  return optionalText(asBody(body).reviewNote, "Review note", 1000);
}

function parseListQuery(query: unknown): SellerApplicationListQuery {
  const source = isRecord(query) ? query : {};

  const rawStatus = source.status;
  let status: SellerApplicationStatus | null = null;
  if (rawStatus !== undefined && rawStatus !== "") {
    if (typeof rawStatus !== "string" || !isStatus(rawStatus)) {
      throw new SellerApplicationError(
        400,
        `status must be one of: ${SELLER_APPLICATION_STATUSES.join(", ")}.`
      );
    }
    status = rawStatus;
  }

  return {
    status,
    limit: parseNonNegativeInt(source.limit, "limit", DEFAULT_LIMIT, MAX_LIMIT),
    skip: parseNonNegativeInt(source.skip, "skip", 0, MAX_SKIP),
  };
}

/* ------------------------------------------------------------------ *
 * Mapping + error translation
 * ------------------------------------------------------------------ */

/** Explicit field-by-field projection — the whitelist that prevents leaks. */
function toApi(document: SellerApplicationDocument): SellerApplication {
  return {
    id: document._id.toHexString(),
    userId: document.userId,
    applicantName: document.applicantName,
    applicantEmail: document.applicantEmail,
    storeName: document.storeName,
    businessDescription: document.businessDescription,
    contactEmail: document.contactEmail,
    phone: document.phone,
    reason: document.reason,
    status: document.status,
    reviewedBy: document.reviewedBy,
    reviewedAt: document.reviewedAt,
    reviewNote: document.reviewNote,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
  };
}

/** Mongo duplicate-key detection (`E11000`), used as the race backstop. */
function isDuplicateKeyError(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }
  if (error.code === 11000) {
    return true;
  }
  return typeof error.message === "string" && error.message.includes("E11000");
}

/**
 * `findOneAndUpdate` on `{ _id, status: "pending" }` returned nothing, so the
 * document exists in some other state (or not at all) — say which.
 */
async function stateConflict(
  collection: Collection<SellerApplicationDocument>,
  objectId: ObjectId
): Promise<SellerApplicationError> {
  const existing = await collection.findOne({ _id: objectId });
  if (!existing) {
    return new SellerApplicationError(404, "Seller application not found.");
  }
  if (existing.status === "approved") {
    return new SellerApplicationError(
      409,
      "This application has already been approved."
    );
  }
  if (existing.status === "rejected") {
    return new SellerApplicationError(
      409,
      "This application has already been rejected."
    );
  }
  return new SellerApplicationError(
    409,
    "This application is not pending and cannot be reviewed."
  );
}

/* ------------------------------------------------------------------ *
 * Writes
 * ------------------------------------------------------------------ */

/**
 * Creates a `pending` application for the caller.
 *
 * `userId`, `applicant*` and `status` all come from the verified session or
 * are hard-coded — never from the request body.
 */
export async function createApplication(
  session: AuthSession,
  body: unknown
): Promise<SellerApplication> {
  const role = session.user.role;
  if (role === "seller" || role === "admin") {
    throw new SellerApplicationError(
      409,
      "You already have seller privileges."
    );
  }

  const input = parseCreateInput(body);
  const collection = getCollection();
  const userId = session.user.id;

  const existing = await collection.findOne({ userId, status: "pending" });
  if (existing) {
    throw new SellerApplicationError(
      409,
      "You already have a pending seller application."
    );
  }

  const now = new Date();
  const document: SellerApplicationDocument = {
    _id: new ObjectId(),
    userId,
    applicantName: session.user.name,
    applicantEmail: session.user.email,
    storeName: input.storeName,
    businessDescription: input.businessDescription,
    contactEmail: input.contactEmail,
    phone: input.phone,
    reason: input.reason,
    status: "pending",
    reviewedBy: null,
    reviewedAt: null,
    reviewNote: null,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await collection.insertOne(document);
    return toApi(document);
  } catch (error) {
    // Two concurrent submissions: the partial unique index rejects the loser.
    if (isDuplicateKeyError(error)) {
      throw new SellerApplicationError(
        409,
        "You already have a pending seller application."
      );
    }
    throw error;
  }
}

/**
 * Approves a pending application and promotes the applicant to `seller`.
 *
 * 1. Atomically flips `pending -> approved` (filter includes the status, so a
 *    concurrent reviewer always loses and gets a 409).
 * 2. Promotes the user.
 * 3. If promotion fails, compensates by returning the application to `pending`
 *    so the whole operation stays retryable.
 */
export async function approveApplication(
  rawId: unknown,
  adminUserId: string,
  body: unknown
): Promise<SellerApplication> {
  const objectId = parseApplicationId(rawId);
  const reviewNote = parseReviewNote(body);
  const collection = getCollection();
  const now = new Date();

  const approved = await collection.findOneAndUpdate(
    { _id: objectId, status: "pending" },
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
    throw await stateConflict(collection, objectId);
  }

  try {
    await promoteToSeller(approved.userId, now);
  } catch (error) {
    console.error(
      `Failed to promote user ${approved.userId} to seller; rolling back application ${objectId.toHexString()}:`,
      error
    );
    try {
      await collection.updateOne(
        { _id: objectId, status: "approved" },
        {
          $set: {
            status: "pending",
            reviewedBy: null,
            reviewedAt: null,
            reviewNote: null,
            updatedAt: new Date(),
          },
        }
      );
    } catch (rollbackError) {
      console.error(
        `CRITICAL: failed to roll back application ${objectId.toHexString()}:`,
        rollbackError
      );
    }
    throw new SellerApplicationError(
      500,
      "Could not grant the seller role. The application was returned to pending."
    );
  }

  return toApi(approved);
}

/** Rejects a pending application. Filtering on `pending` is the whole guard. */
export async function rejectApplication(
  rawId: unknown,
  adminUserId: string,
  body: unknown
): Promise<SellerApplication> {
  const objectId = parseApplicationId(rawId);
  const reviewNote = parseReviewNote(body);
  const collection = getCollection();
  const now = new Date();

  const rejected = await collection.findOneAndUpdate(
    { _id: objectId, status: "pending" },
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
    throw await stateConflict(collection, objectId);
  }

  return toApi(rejected);
}

/**
 * Writes `role: "seller"` straight onto the Better Auth user document.
 *
 * `auth.api.updateUser()` cannot do this — the `role` additional field is
 * declared `input: false`, which excludes it from `AdditionalUserFieldsInput`.
 * `_id` is a real ObjectId (see the adapter's `customTransformInput`), so the
 * string id from the session has to be converted.
 */
async function promoteToSeller(userId: string, now: Date): Promise<void> {
  if (!OBJECT_ID_PATTERN.test(userId)) {
    throw new Error(`Stored userId "${userId}" is not a valid ObjectId.`);
  }

  const result = await getDB()
    .collection(USER_COLLECTION)
    .updateOne({ _id: new ObjectId(userId) }, { $set: { role: "seller", updatedAt: now } });

  if (result.matchedCount === 0) {
    throw new Error(`User "${userId}" no longer exists.`);
  }
}

/* ------------------------------------------------------------------ *
 * Reads
 * ------------------------------------------------------------------ */

/** The caller's own applications, newest first. */
export async function listForUser(
  userId: string
): Promise<SellerApplication[]> {
  const documents = await getCollection()
    .find({ userId })
    .sort({ createdAt: -1 })
    .toArray();

  return documents.map(toApi);
}

/** Admin queue with optional status filter and bounded pagination. */
export async function listForAdmin(
  query: unknown
): Promise<SellerApplication[]> {
  const { status, limit, skip } = parseListQuery(query);

  const documents = await getCollection()
    .find(status === null ? {} : { status })
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit)
    .toArray();

  return documents.map(toApi);
}

/** Admin-only single lookup. `rawId` is untrusted Express route input. */
export async function getApplicationById(
  rawId: unknown
): Promise<SellerApplication> {
  const objectId = parseApplicationId(rawId);
  const document = await getCollection().findOne({ _id: objectId });

  if (!document) {
    throw new SellerApplicationError(404, "Seller application not found.");
  }

  return toApi(document);
}
