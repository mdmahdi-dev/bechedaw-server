import type { NextFunction, Request, RequestHandler, Response } from "express";
import { fromNodeHeaders } from "better-auth/node";
import type { auth } from "../config/auth.js";

/**
 * Middleware factory that guards a route behind a valid Better Auth session.
 *
 * The session cookie is read from the incoming Node headers, verified by
 * Better Auth, and then exposed on `req.authSession` for downstream handlers.
 *
 * @param authInstance The configured Better Auth instance from `src/config/auth.ts`.
 * @returns An Express middleware resolving to `401` when unauthenticated.
 */
export function requireAuth(authInstance: typeof auth): RequestHandler {
  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const session = await authInstance.api.getSession({
        headers: fromNodeHeaders(req.headers),
      });

      if (!session) {
        res.status(401).json({
          success: false,
          message: "Authentication required.",
        });
        return;
      }

      req.authSession = session;
      next();
    } catch (error) {
      // Unexpected failures belong to Express' error handling pipeline.
      next(error);
    }
  };
}
