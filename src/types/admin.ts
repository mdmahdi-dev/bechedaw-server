import type { ListingStatus } from "./listing.js";
import type { SellerApplicationStatus } from "./seller-application.js";

/**
 * How many documents sit in each status of one queue. Every status of the
 * union is always present — a status with no documents simply counts `0`.
 */
export type StatusCounts<TStatus extends string> = Record<TStatus, number>;

/** Better Auth's three account roles, counted the same way. */
export const USER_ROLES = ["buyer", "seller", "admin"] as const;

export type UserRole = (typeof USER_ROLES)[number];

/**
 * Aggregated counters behind the admin dashboard overview: both moderation
 * queues broken down by status, plus the account mix. Built with two
 * `$group` aggregations (plus one for users) — never by scanning documents
 * into memory.
 */
export type AdminStats = {
  applications: StatusCounts<SellerApplicationStatus>;
  listings: StatusCounts<ListingStatus>;
  users: StatusCounts<UserRole>;
};
