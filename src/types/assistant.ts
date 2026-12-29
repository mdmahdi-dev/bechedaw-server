import type { ListingCategory, ListingCondition } from "./listing.js";

/** Longest message the assistant accepts, in characters (after trimming). */
export const MAX_ASSISTANT_MESSAGE_LENGTH = 1000;

/** Whitelisted, already-validated payload for the assistant request. */
export type AssistantRequest = {
  message: string;
};

/**
 * The subset of an approved listing that is ever shown to the model or the
 * client through the assistant. Deliberately excludes `sellerId`, `status`
 * and the admin review trail so nothing internal can leak, and excludes
 * `images` because the assistant only answers text questions.
 */
export type GroundedListing = {
  id: string;
  title: string;
  description: string;
  category: ListingCategory;
  /** Same unit as the public browse: whole cents, rounded to 2 decimals. */
  price: number;
  condition: ListingCondition;
  location: string;
};

/** Successful assistant payload, surfaced by the route as `{ success, ... }`. */
export type AssistantReply = {
  reply: string;
  listings: GroundedListing[];
};
