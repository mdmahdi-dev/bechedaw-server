import { Router } from "express";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { auth } from "../config/auth.js";
import { requireAuth } from "../middlewares/require-auth.js";
import { requireRole } from "../middlewares/require-role.js";
import type { AuthSession } from "../types/express.js";
import { getAdminStats } from "../services/admin.service.js";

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
 * Builds the admin router.
 *
 * Everything mounted here sits behind `requireRole("admin")`, which reads the
 * role from the verified session — no request input can widen access. The
 * router is deliberately thin: it only serialises what the service returns,
 * keeping the response contract (`{ success, stats }`) in one place.
 *
 * @param authInstance The configured Better Auth instance from `src/config/auth.ts`.
 * @returns An Express router mounted under `/api/admin`.
 */
export function createAdminRouter(authInstance: typeof auth): Router {
  const router = Router();

  const authenticated = requireAuth(authInstance);
  const adminOnly = requireRole("admin");

  // Dashboard counters: both moderation queues by status, plus accounts by
  // role. Counts are aggregated inside MongoDB, never scanned into memory.
  router.get(
    "/stats",
    authenticated,
    adminOnly,
    withSession(async (_req, res) => {
      const stats = await getAdminStats();
      res.status(200).json({ success: true, stats });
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

      console.error("Unexpected admin error:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error.",
      });
    }
  );

  return router;
}
