import type { ObjectId } from "mongodb";

/**
 * Every state a listing can be in, in lifecycle order.
 *
 * `pending` is the only state a seller can create and the only state an edit
 * can reset to; approve/reject both filter on `pending`, and the public
 * browse only ever reads `approved`.
 */
export const LISTING_STATUSES = ["pending", "approved", "rejected"] as const;

export type ListingStatus = (typeof LISTING_STATUSES)[number];

/** The ten product categories a listing may declare. */
export const LISTING_CATEGORIES = [
  "electronics",
  "fashion",
  "home",
  "beauty",
  "sports",
  "books",
  "toys",
  "grocery",
  "automotive",
  "other",
] as const;

export type ListingCategory = (typeof LISTING_CATEGORIES)[number];

/** Seller-declared item condition, from best to worst. */
export const LISTING_CONDITIONS = [
  "new",
  "like_new",
  "good",
  "fair",
  "poor",
] as const;

export type ListingCondition = (typeof LISTING_CONDITIONS)[number];

/** Sort orders supported by the public browse endpoint. */
export const LISTING_SORTS = [
  "newest",
  "oldest",
  "price_asc",
  "price_desc",
] as const;

export type ListingSort = (typeof LISTING_SORTS)[number];

/**
 * Document as stored in the `listing` collection.
 *
 * Declared as a `type` rather than an `interface` on purpose: TypeScript only
 * infers an implicit index signature for object *type aliases*, and
 * `Collection<TSchema extends Document>` requires one.
 *
 * `_id` is a real `ObjectId`; it is exposed to clients as `id`.
 */
export type ListingDocument = {
  _id: ObjectId;
  /** Better Auth `user.id` — always taken from the verified session, never the body. */
  sellerId: string;
  title: string;
  description: string;
  category: ListingCategory;
  /** Stored in whole cents: rounded to 2 decimal places, always > 0. */
  price: number;
  condition: ListingCondition;
  location: string;
  /** Absolute http(s) image URLs; the API stores references, never bytes. */
  images: string[];
  /** Hard-coded `pending` on create and reset to `pending` on every edit. */
  status: ListingStatus;
  /** Admin review trail — written only by approve/reject, cleared by edits. */
  reviewedBy: string | null;
  reviewedAt: Date | null;
  reviewNote: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * Public API representation: `_id` re-surfaced as `id`, nothing else added.
 * Built field-by-field in the service so no internal-only field can leak.
 */
export type Listing = Omit<ListingDocument, "_id"> & {
  id: string;
};

/** Whitelisted, already-validated payload for creating a listing. */
export type CreateListingInput = {
  title: string;
  description: string;
  category: ListingCategory;
  price: number;
  condition: ListingCondition;
  location: string;
  images: string[];
};

/** Partial, already-validated payload for editing a listing (PATCH). */
export type UpdateListingInput = Partial<CreateListingInput>;

/** Parsed, bounded query parameters for the seller's own listings. */
export type ListingListQuery = {
  status: ListingStatus | null;
  limit: number;
  skip: number;
};

/** Parsed, bounded query parameters for the public approved-only browse. */
export type ListingBrowseQuery = {
  /** Validated search text; split into terms matched against title OR description. */
  search: string | null;
  category: ListingCategory | null;
  condition: ListingCondition | null;
  minPrice: number | null;
  maxPrice: number | null;
  /** Raw location text; matched case-insensitively as a substring. */
  location: string | null;
  sort: ListingSort;
  limit: number;
  skip: number;
};
