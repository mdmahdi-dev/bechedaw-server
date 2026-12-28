import { Router } from "express";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { auth } from "../config/auth.js";
import { requireAuth } from "../middlewares/require-auth.js";
import { requireRole } from "../middlewares/require-role.js";
import type { AuthSession } from "../types/express.js";
import {
  ListingError,
  approveListing,
  createListing,
  deleteListing,
  getAdminById,
  getPublicById,
  listForAdmin,
  listMine,
  listPublic,
  rejectListing,
  updateListing,
} from "../services/listing.service.js";

type AuthedHandler = (
  req: Request,
  res: Response,
  session: AuthSession,
  next: NextFunction
) => Promise<void>;

/**
 * Runs an async handler with a guaranteed session and forwards any rejection
 * to the router's error handler. `requireAuth` already populated the session;
 * the guard here exists because the property is optional on the request type.
 */
function withSession(handler: AuthedHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const session = req.authSession;

    if (!session) {
      res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
      return;
    }

    void handler(req, res, session, next).catch(next);
  };
}

/** Runs an async handler without a session (the two public routes). */
function asyncRoute(
  handler: (req: Request, res: Response) => Promise<void>
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    void handler(req, res).catch(next);
  };
}

/**
 * Builds the listing routes.
 *
 * Sellers manage their own listings (ownership is enforced inside every
 * MongoDB query), admins moderate through `/admin…`, and the public may only
 * ever see approved listings. Roles come from the verified session via
 * `requireRole` — nothing from the request body is trusted for `sellerId`,
 * `status` or any review field.
 *
 * Route order matters: `/mine` and `/admin` are registered before `/:id` so
 * they are never parsed as an ObjectId, and the public `GET /:id` is last.
 *
 * @param authInstance The configured Better Auth instance from `src/config/auth.ts`.
 * @returns An Express router mounted under `/api/listings`.
 */
export function createListingRouter(authInstance: typeof auth): Router {
  const router = Router();

  const authenticated = requireAuth(authInstance);
  const sellerOnly = requireRole("seller");
  const adminOnly = requireRole("admin");

  /* ---------------- Seller ---------------- */

  // Create. `201` on success; the listing always starts as `pending`.
  router.post(
    "/",
    authenticated,
    sellerOnly,
    withSession(async (req, res, session) => {
      const listing = await createListing(session, req.body);
      res.status(201).json({ success: true, listing });
    })
  );

  // Own listings (`?status=&limit=&skip=`). Registered before `/:id`.
  router.get(
    "/mine",
    authenticated,
    sellerOnly,
    withSession(async (req, res, session) => {
      const listings = await listMine(session.user.id, req.query);
      res.status(200).json({ success: true, listings });
    })
  );

  /* ---------------- Public (approved only) ---------------- */

  // Browse: `?search=&category=&condition=&minPrice=&maxPrice=&location=`
  //         `&sort=newest|oldest|price_asc|price_desc&limit=&skip=`.
  // The `approved` filter is hard-coded in the service, so no query
  // parameter can widen it.
  router.get(
    "/",
    asyncRoute(async (req, res) => {
      const listings = await listPublic(req.query);
      res.status(200).json({ success: true, listings });
    })
  );

  /* ---------------- Admin ---------------- */

  // Moderation queue: `?status=pending|approved|rejected&limit=&skip=`,
  // defaulting to `pending`.
  router.get(
    "/admin",
    authenticated,
    adminOnly,
    withSession(async (req, res) => {
      const listings = await listForAdmin(req.query);
      res.status(200).json({ success: true, listings });
    })
  );

  router.get(
    "/admin/:id",
    authenticated,
    adminOnly,
    withSession(async (req, res) => {
      const listing = await getAdminById(req.params.id);
      res.status(200).json({ success: true, listing });
    })
  );

  // Atomically `pending -> approved`. Optionally send `expectedUpdatedAt`
  // (the `updatedAt` the admin reviewed) to reject stale approvals.
  router.post(
    "/admin/:id/approve",
    authenticated,
    adminOnly,
    withSession(async (req, res, session) => {
      const listing = await approveListing(
        req.params.id,
        session.user.id,
        req.body
      );
      res.status(200).json({ success: true, listing });
    })
  );

  // Atomically `pending -> rejected`; a second attempt gets `409`.
  router.post(
    "/admin/:id/reject",
    authenticated,
    adminOnly,
    withSession(async (req, res, session) => {
      const listing = await rejectListing(
        req.params.id,
        session.user.id,
        req.body
      );
      res.status(200).json({ success: true, listing });
    })
  );

  /* ---------------- Seller mutations ---------------- */

  // Edit. Ownership is part of the query filter; every edit resets the
  // listing to `pending` so changed content is re-moderated.
  router.patch(
    "/:id",
    authenticated,
    sellerOnly,
    withSession(async (req, res, session) => {
      const listing = await updateListing(
        req.params.id,
        session.user.id,
        req.body
      );
      res.status(200).json({ success: true, listing });
    })
  );

  // Delete. Ownership is part of the query filter.
  router.delete(
    "/:id",
    authenticated,
    sellerOnly,
    withSession(async (req, res, session) => {
      await deleteListing(req.params.id, session.user.id);
      res.status(200).json({ success: true, message: "Listing deleted." });
    })
  );

  /* ---------------- Public detail (last) ---------------- */

  // Approved only — pending/rejected listings answer 404, so their
  // existence cannot be probed anonymously.
  router.get(
    "/:id",
    asyncRoute(async (req, res) => {
      const listing = await getPublicById(req.params.id);
      res.status(200).json({ success: true, listing });
    })
  );

  /* ---------------- Errors ---------------- */

  // Router-scoped JSON error handler: keeps this API's error contract
  // consistent without widening the change to `src/index.ts`.
  router.use(
    (
      error: unknown,
      _req: Request,
      res: Response,
      next: NextFunction
    ): void => {
      if (res.headersSent) {
        next(error);
        return;
      }

      if (error instanceof ListingError) {
        res.status(error.status).json({
          success: false,
          message: error.message,
        });
        return;
      }

      console.error("Unexpected listing error:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error.",
      });
    }
  );

  return router;
}
