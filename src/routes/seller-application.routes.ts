import { Router } from "express";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { auth } from "../config/auth.js";
import { requireAuth } from "../middlewares/require-auth.js";
import { requireRole } from "../middlewares/require-role.js";
import type { AuthSession } from "../types/express.js";
import {
  SellerApplicationError,
  approveApplication,
  createApplication,
  getApplicationById,
  listForAdmin,
  listForUser,
  rejectApplication,
} from "../services/seller-application.service.js";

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

/**
 * Builds the seller application routes.
 *
 * Applicants may submit and track their own application; every review
 * operation is behind `requireRole("admin")`, which reads the role from the
 * verified session — a buyer can never approve their own application, and
 * nothing from the request body is trusted for `userId`, `status`, `role` or
 * any review field.
 *
 * @param authInstance The configured Better Auth instance from `src/config/auth.ts`.
 * @returns An Express router mounted under `/api/seller-applications`.
 */
export function createSellerApplicationRouter(
  authInstance: typeof auth
): Router {
  const router = Router();

  const authenticated = requireAuth(authInstance);
  const adminOnly = requireRole("admin");

  /* ---------------- Applicant ---------------- */

  // Submit. `201` on success, `409` when a pending application already exists.
  router.post(
    "/",
    authenticated,
    withSession(async (req, res, session) => {
      const application = await createApplication(session, req.body);
      res.status(201).json({ success: true, application });
    })
  );

  // Own status/history. Registered before `/:id` so "mine" is never parsed
  // as an ObjectId.
  router.get(
    "/mine",
    authenticated,
    withSession(async (req, res, session) => {
      const applications = await listForUser(session.user.id);
      res.status(200).json({ success: true, applications });
    })
  );

  /* ---------------- Admin ---------------- */

  // Queue: `?status=pending|approved|rejected&limit=&skip=`.
  router.get(
    "/",
    authenticated,
    adminOnly,
    withSession(async (req, res) => {
      const applications = await listForAdmin(req.query);
      res.status(200).json({ success: true, applications });
    })
  );

  router.get(
    "/:id",
    authenticated,
    adminOnly,
    withSession(async (req, res) => {
      const application = await getApplicationById(req.params.id);
      res.status(200).json({ success: true, application });
    })
  );

  // Atomically `pending -> approved`, then promotes the applicant to seller.
  router.post(
    "/:id/approve",
    authenticated,
    adminOnly,
    withSession(async (req, res, session) => {
      const application = await approveApplication(
        req.params.id,
        session.user.id,
        req.body
      );
      res.status(200).json({ success: true, application });
    })
  );

  // Atomically `pending -> rejected`; a second attempt gets `409`.
  router.post(
    "/:id/reject",
    authenticated,
    adminOnly,
    withSession(async (req, res, session) => {
      const application = await rejectApplication(
        req.params.id,
        session.user.id,
        req.body
      );
      res.status(200).json({ success: true, application });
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

      if (error instanceof SellerApplicationError) {
        res.status(error.status).json({
          success: false,
          message: error.message,
        });
        return;
      }

      console.error("Unexpected seller application error:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error.",
      });
    }
  );

  return router;
}
