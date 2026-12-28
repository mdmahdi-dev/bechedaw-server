import type { ObjectId } from "mongodb";

/**
 * Every state a seller application can be in, in lifecycle order.
 *
 * `pending` is the only state an applicant can create and the only state an
 * admin can move forward from — approve/reject both filter on `pending`.
 */
export const SELLER_APPLICATION_STATUSES = [
  "pending",
  "approved",
  "rejected",
] as const;

export type SellerApplicationStatus = (typeof SELLER_APPLICATION_STATUSES)[number];

/**
 * Document as stored in the `sellerApplication` collection.
 *
 * Declared as a `type` rather than an `interface` on purpose: TypeScript only
 * infers an implicit index signature for object *type aliases*, and
 * `Collection<TSchema extends Document>` requires one.
 *
 * `_id` is a real `ObjectId` (the same convention Better Auth's adapter uses);
 * it is exposed to clients as `id`.
 */
export type SellerApplicationDocument = {
  _id: ObjectId;
  /** Better Auth `user.id` — always taken from the verified session, never the body. */
  userId: string;
  /** Snapshot of the applicant at submission time, so the admin queue is readable. */
  applicantName: string;
  applicantEmail: string;
  storeName: string;
  businessDescription: string;
  contactEmail: string | null;
  phone: string | null;
  reason: string | null;
  status: SellerApplicationStatus;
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
export type SellerApplication = Omit<SellerApplicationDocument, "_id"> & {
  id: string;
};

/** Whitelisted, already-validated payload for creating an application. */
export type CreateSellerApplicationInput = {
  storeName: string;
  businessDescription: string;
  contactEmail: string | null;
  phone: string | null;
  reason: string | null;
};

/** Parsed, bounded query parameters for the admin queue listing. */
export type SellerApplicationListQuery = {
  status: SellerApplicationStatus | null;
  limit: number;
  skip: number;
};
