import { ObjectId } from "mongodb";
import type { Collection, Filter, IndexDescription, Sort } from "mongodb";
import { getDB } from "../config/database.js";
import type { AuthSession } from "../types/express.js";
import type { ListingDocument } from "../types/listing.js";
import {
  ORDER_CURRENCY,
  ORDER_STATUSES,
  type CreateOrderInput,
  type Order,
  type OrderDocument,
  type OrderListQuery,
  type OrderStatus,
  type SellerSalesResult,
} from "../types/order.js";

const ORDER_COLLECTION = "order";
const LISTING_COLLECTION = "listing";
const USER_COLLECTION = "user";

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
export class OrderError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "OrderError";
    this.status = status;
  }
}

/**
 * Required indexes.
 *
 * The first one is the hard guarantee behind "a listing can only be on one
 * active order at a time". It is unique *and* partial, so:
 *
 * - two buyers racing to order the same listing can never both insert —
 *   MongoDB enforces the index inside the insert itself, so there is no
 *   check-then-insert window for either side to slip through;
 * - a cancelled or refunded order `$unset`s its `activeListingId` and drops
 *   out of the index, so the listing becomes orderable again;
 * - the same buyer double-submitting gets the same `409` as a rival buyer,
 *   because both collide on the same key.
 *
 * `$in` is deliberately not used in the partial filter (MongoDB rejects it);
 * the presence of the field carries the "still active" meaning instead.
 */
const ORDER_INDEXES: IndexDescription[] = [
  {
    name: "uq_order_activeListingId",
    key: { activeListingId: 1 },
    unique: true,
    partialFilterExpression: { activeListingId: { $exists: true } },
  },
  {
    name: "ix_order_buyer_createdAt",
    key: { buyerId: 1, createdAt: -1 },
  },
  {
    name: "ix_order_seller_createdAt",
    key: { sellerId: 1, createdAt: -1 },
  },
  {
    name: "ix_order_status_createdAt",
    key: { status: 1, createdAt: -1 },
  },
];

/** Newest first for every order list; the three read indexes above back it. */
const LIST_SORT: Sort = { createdAt: -1 };

/* ------------------------------------------------------------------ *
 * Collection + index setup
 * ------------------------------------------------------------------ */

function getOrderCollection(): Collection<OrderDocument> {
  // Resolved lazily so importing this module never touches the DB before
  // `connectDB()` has run (mirrors `config/auth.ts`'s dynamic import).
  return getDB().collection<OrderDocument>(ORDER_COLLECTION);
}

function getListingCollection(): Collection<ListingDocument> {
  return getDB().collection<ListingDocument>(LISTING_COLLECTION);
}

/**
 * Creates every index this feature depends on and then verifies it really
 * exists. Throws on any failure so `index.ts` aborts startup — running without
 * the unique partial index would silently allow two active orders on one
 * listing, which is exactly the bug it exists to prevent.
 */
export async function ensureOrderIndexes(): Promise<void> {
  try {
    const collection = getOrderCollection();

    await collection.createIndexes(ORDER_INDEXES);

    const existing = new Set(
      (await collection.listIndexes().toArray()).map((index) => index.name)
    );
    const missing = ORDER_INDEXES.filter(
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
      `Unable to create required indexes on "${ORDER_COLLECTION}": ${reason}. ` +
        "Startup aborted so duplicate active orders cannot occur.",
      { cause: error }
    );
  }

  console.log(`MongoDB indexes ensured on "${ORDER_COLLECTION}".`);
}

/* ------------------------------------------------------------------ *
 * Validation helpers (no schema library in this project)
 * ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asBody(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new OrderError(400, "Request body must be a JSON object.");
  }
  return value;
}

/**
 * Validates an id and returns its canonical lowercase hex form.
 *
 * Canonicalising matters: `activeListingId` is the unique index key, so two
 * spellings of the same listing (`ABC…` and `abc…`) must not be able to
 * produce two different keys.
 */
function parseObjectId(value: unknown, label: string): ObjectId {
  if (typeof value !== "string" || !OBJECT_ID_PATTERN.test(value)) {
    throw new OrderError(400, `Invalid ${label} id.`);
  }
  return new ObjectId(value);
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
    throw new OrderError(400, "limit must be a positive integer.");
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
    throw new OrderError(400, `limit must be between 1 and ${MAX_LIMIT}.`);
  }
  return parsed;
}

function parseNonNegativeInt(value: unknown, label: string, max: number): number {
  if (value === undefined || value === "") {
    return 0;
  }
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new OrderError(400, `${label} must be a non-negative integer.`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed > max) {
    throw new OrderError(400, `${label} must be between 0 and ${max}.`);
  }
  return parsed;
}

function parseStatusFilter(value: unknown): OrderStatus | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (
    typeof value !== "string" ||
    !(ORDER_STATUSES as readonly string[]).includes(value)
  ) {
    throw new OrderError(
      400,
      `status must be one of: ${ORDER_STATUSES.join(", ")}.`
    );
  }
  return value as OrderStatus;
}

/**
 * Builds the insert payload from an explicit whitelist. `sellerId`, `price`,
 * `status` and every other key a client might send are simply never read —
 * they are resolved from the verified session and the database listing below.
 */
function parseCreateInput(body: unknown): CreateOrderInput {
  const source = asBody(body);
  return {
    listingId: parseObjectId(source.listingId, "listing").toHexString(),
  };
}

function parseListQuery(query: unknown): OrderListQuery {
  const source = isRecord(query) ? query : {};
  return {
    status: parseStatusFilter(source.status),
    limit: parseLimit(source.limit),
    skip: parseNonNegativeInt(source.skip, "skip", MAX_SKIP),
  };
}

/* ------------------------------------------------------------------ *
 * Mapping + error translation
 * ------------------------------------------------------------------ */

/**
 * Explicit field-by-field projection — the whitelist that prevents leaks.
 *
 * `activeListingId` is intentionally absent: it is the internal lock the
 * unique index keys on and duplicates `listingId`, so it never reaches a
 * client.
 */
function toApi(document: OrderDocument): Order {
  return {
    id: document._id.toHexString(),
    buyerId: document.buyerId,
    sellerId: document.sellerId,
    listingId: document.listingId,
    listingSnapshot: {
      title: document.listingSnapshot.title,
      images: [...document.listingSnapshot.images],
      location: document.listingSnapshot.location,
      price: document.listingSnapshot.price,
    },
    amount: document.amount,
    amountCents: document.amountCents,
    currency: document.currency,
    status: document.status,
    stripeSessionId: document.stripeSessionId,
    paidAt: document.paidAt,
    cancelledAt: document.cancelledAt,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
  };
}

function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === 11000 || code === 11001;
}

/**
 * The unique index rejected the insert, so an active order already holds the
 * listing. Say *who* holds it: the same buyer gets "you already have one",
 * everyone else gets "someone else does" — never leaking the other buyer's
 * identity either way.
 */
async function activeOrderConflict(
  listingId: string,
  buyerId: string
): Promise<OrderError> {
  const existing = await getOrderCollection().findOne({ activeListingId: listingId });

  if (existing && existing.buyerId === buyerId) {
    return new OrderError(
      409,
      "You already have an active order for this listing."
    );
  }
  return new OrderError(409, "This listing already has an active order.");
}

/* ------------------------------------------------------------------ *
 * Writes
 * ------------------------------------------------------------------ */

/**
 * Places an order for the caller.
 *
 * Trust boundaries, in order:
 *
 * 1. `buyerId` comes from the verified session — never the body.
 * 2. The listing must exist *and* be `approved`; `pending`/`rejected` are
 *    indistinguishable from missing, so their existence cannot be probed.
 * 3. `sellerId` and every price field are copied from that listing document.
 * 4. Ordering your own listing is a `403`.
 * 5. The insert is guarded by the unique partial index on `activeListingId`,
 *    so concurrent orders on one listing resolve to exactly one `201` and one
 *    `409` — the loser is decided by MongoDB, not by a race in this code.
 */
export async function createOrder(
  session: AuthSession,
  body: unknown
): Promise<Order> {
  const input = parseCreateInput(body);
  const buyerId = session.user.id;

  const listing = await getListingCollection().findOne({
    _id: new ObjectId(input.listingId),
  });

  if (!listing || listing.status !== "approved") {
    throw new OrderError(404, "Listing not found.");
  }

  if (String(listing.sellerId) === buyerId) {
  throw new OrderError(403, "You cannot order your own listing.");
}

  const now = new Date();
  const document: OrderDocument = {
    _id: new ObjectId(),
    buyerId,
    sellerId: listing.sellerId,
    listingId: input.listingId,
    listingSnapshot: {
      title: listing.title,
      images: [...listing.images],
      location: listing.location,
      price: listing.price,
    },
    amount: listing.price,
    amountCents: Math.round(listing.price * 100),
    currency: ORDER_CURRENCY,
    status: "pending",
    activeListingId: input.listingId,
    stripeSessionId: null,
    paidAt: null,
    cancelledAt: null,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await getOrderCollection().insertOne(document);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw await activeOrderConflict(input.listingId, buyerId);
    }
    throw error;
  }

  return toApi(document);
}

/* ------------------------------------------------------------------ *
 * Reads
 * ------------------------------------------------------------------ */

/**
 * The caller's own purchases, newest first (`?status=&limit=&skip=`).
 *
 * The filter is built from `session.user.id` only, so a query parameter can
 * never widen it to someone else's orders.
 */
export async function listMyOrders(
  session: AuthSession,
  query: unknown
): Promise<Order[]> {
  const { status, limit, skip } = parseListQuery(query);

  const filter: Filter<OrderDocument> = { buyerId: session.user.id };
  if (status !== null) {
    filter.status = status;
  }

  const documents = await getOrderCollection()
    .find(filter)
    .sort(LIST_SORT)
    .skip(skip)
    .limit(limit)
    .toArray();

  return documents.map((document) => toApi(document));
}

type BuyerDocument = {
  _id: ObjectId;
  name?: unknown;
  email?: unknown;
};

type SellerOrderStatusTotals = {
  _id: OrderStatus;
  count: number;
  amountCents: number;
};

function parseSellerSalesQuery(query: unknown): Pick<OrderListQuery, "limit" | "skip"> {
  const source = isRecord(query) ? query : {};
  return {
    limit: parseLimit(source.limit),
    skip: parseNonNegativeInt(source.skip, "skip", MAX_SKIP),
  };
}

/**
 * Seller sales are scoped only by the verified session. The request may
 * provide pagination, but never an identity filter.
 */
export async function listSellerSales(
  session: AuthSession,
  query: unknown
): Promise<SellerSalesResult> {
  if (session.user.role !== "seller") {
    throw new OrderError(403, "Seller access required.");
  }

  const { limit, skip } = parseSellerSalesQuery(query);
  const sellerId = session.user.id;
  const orderCollection = getOrderCollection();

  const [documents, statusTotals, totalListings] = await Promise.all([
    orderCollection
      .find({ sellerId })
      .sort(LIST_SORT)
      .skip(skip)
      .limit(limit)
      .toArray(),
    orderCollection
      .aggregate<SellerOrderStatusTotals>([
        { $match: { sellerId } },
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
            amountCents: { $sum: "$amountCents" },
          },
        },
      ])
      .toArray(),
    getListingCollection().countDocuments({ sellerId }),
  ]);

  const buyerIds = [
    ...new Set(
      documents
        .map((document) => document.buyerId)
        .filter((buyerId) => OBJECT_ID_PATTERN.test(buyerId))
    ),
  ];
  const buyerDocuments =
    buyerIds.length === 0
      ? []
      : await getDB()
          .collection<BuyerDocument>(USER_COLLECTION)
          .find(
            { _id: { $in: buyerIds.map((buyerId) => new ObjectId(buyerId)) } },
            { projection: { name: 1, email: 1 } }
          )
          .toArray();
  const buyersById = new Map(
    buyerDocuments.map((buyer) => [buyer._id.toHexString(), buyer])
  );

  const summary = statusTotals.reduce(
    (totals, row) => {
      totals.totalOrders += row.count;
      if (row._id === "paid") {
        totals.pendingShipments += row.count;
      }
      if (row._id === "paid" || row._id === "shipped" || row._id === "delivered") {
        totals.totalRevenueCents += row.amountCents;
      }
      return totals;
    },
    {
      totalListings,
      totalOrders: 0,
      totalRevenueCents: 0,
      pendingShipments: 0,
    }
  );

  return {
    orders: documents.map((document) => {
      const buyer = buyersById.get(document.buyerId);
      return {
        ...toApi(document),
        buyer: {
          name: typeof buyer?.name === "string" ? buyer.name : "Buyer unavailable",
          email: typeof buyer?.email === "string" ? buyer.email : "",
        },
      };
    }),
    summary,
  };
}

function parseSellerStatusInput(body: unknown): "shipped" | "delivered" {
  const source = asBody(body);
  if (
    Object.keys(source).length !== 1 ||
    !Object.prototype.hasOwnProperty.call(source, "status")
  ) {
    throw new OrderError(400, "Only the order status may be updated.");
  }
  if (source.status !== "shipped" && source.status !== "delivered") {
    throw new OrderError(400, "status must be shipped or delivered.");
  }
  return source.status;
}

/** Applies only the two allowed seller fulfillment transitions. */
export async function updateSellerOrderStatus(
  session: AuthSession,
  rawId: unknown,
  body: unknown
): Promise<Order> {
  if (session.user.role !== "seller") {
    throw new OrderError(403, "Seller access required.");
  }

  const objectId = parseObjectId(rawId, "order");
  const nextStatus = parseSellerStatusInput(body);
  const previousStatus = nextStatus === "shipped" ? "paid" : "shipped";
  const sellerId = session.user.id;
  const orders = getOrderCollection();

  const result = await orders.updateOne(
    { _id: objectId, sellerId, status: previousStatus },
    { $set: { status: nextStatus, updatedAt: new Date() } }
  );

  if (result.matchedCount !== 1) {
    const ownedOrder = await orders.findOne({ _id: objectId, sellerId });
    if (!ownedOrder) {
      throw new OrderError(404, "Order not found.");
    }
    throw new OrderError(409, `Order cannot be marked ${nextStatus}.`);
  }

  const updatedOrder = await orders.findOne({ _id: objectId, sellerId });
  if (!updatedOrder) {
    throw new OrderError(404, "Order not found.");
  }
  return toApi(updatedOrder);
}

/**
 * One order, readable by its buyer, its seller, or an admin.
 *
 * Everyone else — including a valid account that simply is not party to the
 * order — gets the same `404` as a non-existent id, so order ids cannot be
 * probed to discover that a transaction exists.
 */
export async function getOrderById(
  session: AuthSession,
  rawId: unknown
): Promise<Order> {
  const objectId = parseObjectId(rawId, "order");
  const document = await getOrderCollection().findOne({ _id: objectId });

  if (!document) {
    throw new OrderError(404, "Order not found.");
  }

  const userId = session.user.id;
  const isParty =
    document.buyerId === userId ||
    document.sellerId === userId ||
    session.user.role === "admin";

  if (!isParty) {
    throw new OrderError(404, "Order not found.");
  }

  return toApi(document);
}
