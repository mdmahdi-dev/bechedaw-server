import type { ObjectId } from "mongodb";

/**
 * Every state an order can be in, in lifecycle order.
 *
 * `pending` is the only state an order is created in. Payment statuses
 * (`paid`, `payment_failed`) and fulfilment statuses (`shipped`, `delivered`)
 * are transitions the payment and seller workflows apply later; `cancelled`
 * and `refunded` are terminal and release the listing lock
 * (`activeListingId`).
 */
export const ORDER_STATUSES = [
  "pending",
  "paid",
  "shipped",
  "delivered",
  "payment_failed",
  "cancelled",
  "refunded",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

/**
 * Statuses from which an order can never move again.
 *
 * Reaching one of these is exactly when `activeListingId` is `$unset`, which
 * is what lets the unique partial index treat the listing as available again.
 */
export const TERMINAL_ORDER_STATUSES = ["cancelled", "refunded"] as const;

export type TerminalOrderStatus = (typeof TERMINAL_ORDER_STATUSES)[number];

/** Currency every Bechedaw amount is expressed in (mirrors the client's `$` formatting). */
export const ORDER_CURRENCY = "usd";

/**
 * The listing as it was at the moment the order was placed.
 *
 * Listings are editable and moderatable, so an order must never read back
 * through them: a seller who rewrites the title or drops the price after a
 * sale must not change what the buyer already agreed to pay.
 */
export type OrderListingSnapshot = {
  title: string;
  images: string[];
  location: string;
  /** Decimal dollars, exactly as `listing.price` stores them. */
  price: number;
};

/**
 * Document as stored in the `order` collection.
 *
 * Declared as a `type` rather than an `interface` on purpose: TypeScript only
 * infers an implicit index signature for object *type aliases*, and
 * `Collection<TSchema extends Document>` requires one.
 *
 * `_id` is a real `ObjectId`; it is exposed to clients as `id`.
 */
export type OrderDocument = {
  _id: ObjectId;
  /** Better Auth `user.id` — always taken from the verified session, never the body. */
  buyerId: string;
  /** Copied from the listing document at order time, never from the body. */
  sellerId: string;
  /** Canonical lowercase hex of the ordered listing's `_id`. */
  listingId: string;
  listingSnapshot: OrderListingSnapshot;
  /** Decimal dollars copied from `listing.price`. */
  amount: number;
  /** The same amount in the currency's smallest unit, ready for Stripe. */
  amountCents: number;
  currency: string;
  status: OrderStatus;
  /**
   * Present only while the order is non-terminal; `$unset` on
   * `cancelled`/`refunded`.
   *
   * Its value is the canonical `listingId`, so the unique partial index on
   * this field — not an application-level check — is what stops two orders
   * (from the same buyer or two different buyers) from ever being active on
   * one listing at the same time.
   */
  activeListingId?: string;
  /** Assigned by the Stripe Checkout phase; `null` until then. */
  stripeSessionId: string | null;
  paidAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * Public API representation: `_id` re-surfaced as `id` and the internal lock
 * field dropped, because it only ever duplicates `listingId`. Built
 * field-by-field so no internal-only field can leak.
 */
export type Order = Omit<OrderDocument, "_id" | "activeListingId"> & {
  id: string;
};

export type SellerOrder = Order & {
  buyer: {
    name: string;
    email: string;
  };
};

export type SellerSalesSummary = {
  totalListings: number;
  totalOrders: number;
  totalRevenueCents: number;
  pendingShipments: number;
};

export type SellerSalesResult = {
  orders: SellerOrder[];
  summary: SellerSalesSummary;
};

/**
 * Whitelisted, already-validated payload for creating an order.
 *
 * It holds nothing but the listing reference: buyer, seller and price are all
 * resolved server-side, so a tampered body can never set them.
 */
export type CreateOrderInput = {
  listingId: string;
};

/** Parsed, bounded query parameters for the buyer's own order list. */
export type OrderListQuery = {
  status: OrderStatus | null;
  limit: number;
  skip: number;
};
