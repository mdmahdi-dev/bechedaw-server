import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { AuthSession } from "../types/express.js";

/**
 * The roles a Bechedaw user can hold.
 *
 * Derived from the authenticated session's user rather than re-declared, so it
 * can never drift from the `role` additional field configured in
 * `src/config/auth.ts`. `NonNullable` only strips the "no value" markers
 * (`null` / `undefined`) that Better Auth adds because the field is optional —
 * the role union itself stays exactly `"buyer" | "seller" | "admin"`.
 */
export type UserRole = NonNullable<AuthSession["user"]["role"]>;

/**
 * Middleware factory that restricts a route to one or more roles.
 *
 * The role is read exclusively from `req.authSession.user.role`, which is
 * populated by {@link requireAuth} after Better Auth verified the session
 * cookie. Nothing from the request body, query string, or headers is ever
 * consulted, so a client cannot escalate its own privileges.
 *
 * Must be registered after `requireAuth` so a session is present.
 *
 * @param firstRole At least one allowed role (enforced by the signature).
 * @param additionalRoles Any further roles allowed to pass.
 * @returns A synchronous middleware resolving to `401` when there is no
 *          session, or `403` when the session's role is not permitted.
 */
export function requireRole(
  firstRole: UserRole,
  ...additionalRoles: UserRole[]
): RequestHandler {
  // Built once at configuration time, never per request.
  const allowedRoles: readonly UserRole[] = [firstRole, ...additionalRoles];

  return (req: Request, res: Response, next: NextFunction): void => {
    const session = req.authSession;

    if (!session) {
      res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
      return;
    }

    const role = session.user.role;

    // `role === null || role === undefined` narrows the optional field down to
    // the real role union before it is compared against the allow-list.
    if (role === null || role === undefined || !allowedRoles.includes(role)) {
      res.status(403).json({
        success: false,
        message: "You do not have permission to access this resource.",
      });
      return;
    }

    next();
  };
}
