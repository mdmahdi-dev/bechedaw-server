import { getDB } from "../config/database.js";
import { LISTING_STATUSES } from "../types/listing.js";
import { SELLER_APPLICATION_STATUSES } from "../types/seller-application.js";
import {
  USER_ROLES,
  type AdminStats,
  type StatusCounts,
} from "../types/admin.js";

/** Better Auth's own user collection (see `config/auth.ts`: `modelName: "user"`). */
const USER_COLLECTION = "user";
const APPLICATION_COLLECTION = "sellerApplication";
const LISTING_COLLECTION = "listing";

/** Role field on a user document; optional in Better Auth, hence the fallback. */
const USER_ROLE_FIELD = "role";

/**
 * Folds `$group { _id: <status>, count }` rows into a zero-filled record.
 *
 * Grouped values outside the known union (a hand-edited document, say) are
 * ignored rather than surfaced, so the response always matches the declared
 * `StatusCounts` shape exactly.
 */
function foldCounts<TStatus extends string>(
  groups: readonly { readonly _id: unknown; readonly count: number }[],
  statuses: readonly TStatus[]
): StatusCounts<TStatus> {
  const counts = Object.fromEntries(
    statuses.map((status) => [status, 0])
  ) as StatusCounts<TStatus>;

  for (const group of groups) {
    if (typeof group._id === "string" && (statuses as readonly string[]).includes(group._id)) {
      counts[group._id as TStatus] = group.count;
    }
  }

  return counts;
}

/**
 * Runs one `$group`-by-`field` count over a collection and folds the result
 * into a zero-filled `StatusCounts`. A single aggregation per collection, so
 * the dashboard costs three round trips regardless of how many documents
 * exist — no document is ever pulled into memory just to be counted.
 *
 * `fallback` (used for the optional Better Auth `role` field) replaces a
 * missing value before grouping, so accounts written before the field
 * existed still land in their default bucket instead of a `null` group.
 */
async function countByField<TStatus extends string>(
  collectionName: string,
  field: string,
  statuses: readonly TStatus[],
  fallback?: TStatus
): Promise<StatusCounts<TStatus>> {
  const groupKey =
    fallback === undefined
      ? `$${field}`
      : { $ifNull: [`$${field}`, fallback] };

  const groups = await getDB()
    .collection(collectionName)
    .aggregate<{ _id: unknown; count: number }>([
      { $group: { _id: groupKey, count: { $sum: 1 } } },
    ])
    .toArray();

  return foldCounts(groups, statuses);
}

/**
 * Dashboard statistics for the admin overview.
 *
 * Three independent aggregations — seller applications by `status`, listings
 * by `status`, accounts by `role` — which are safe to run concurrently
 * because they touch different collections. `Promise.all` therefore keeps
 * the endpoint at the latency of the slowest single count.
 *
 * @returns Per-status counts for both queues and per-role account counts;
 *          every key of every union is present, missing buckets being `0`.
 */
export async function getAdminStats(): Promise<AdminStats> {
  const [applications, listings, users] = await Promise.all([
    countByField(
      APPLICATION_COLLECTION,
      "status",
      SELLER_APPLICATION_STATUSES
    ),
    countByField(LISTING_COLLECTION, "status", LISTING_STATUSES),
    // `role` is optional in Better Auth; anything missing counts as the
    // default "buyer" rather than falling into a `null` bucket.
    countByField(USER_COLLECTION, USER_ROLE_FIELD, USER_ROLES, "buyer"),
  ]);

  return {
    applications,
    listings,
    users,
  };
}
