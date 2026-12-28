import { Router } from "express";
import type { Request, Response } from "express";
import type { auth } from "../config/auth.js";
import { requireAuth } from "../middlewares/require-auth.js";

/**
 * Builds the authenticated user routes.
 *
 * Every handler is protected by `requireAuth`, so `req.authSession` is always
 * populated by the time the handler runs. Only non-sensitive user fields are
 * ever serialized — never session tokens, cookies, or credentials.
 *
 * @param authInstance The configured Better Auth instance from `src/config/auth.ts`.
 * @returns An Express router mounted under `/api/users`.
 */
export function createUserRouter(authInstance: typeof auth): Router {
  const router = Router();

  router.get(
    "/me",
    requireAuth(authInstance),
    (req: Request, res: Response): void => {
      const session = req.authSession;

      // Defensive guard: `requireAuth` guarantees this, but the property is
      // optional on the Express request type.
      if (!session) {
        res.status(401).json({
          success: false,
          message: "Authentication required.",
        });
        return;
      }

      const { user } = session;

      res.status(200).json({
        success: true,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          image: user.image ?? null,
          emailVerified: user.emailVerified,
          role: user.role ?? null,
          createdAt: user.createdAt,
          updatedAt: user.updatedAt,
        },
      });
    }
  );

  return router;
}
