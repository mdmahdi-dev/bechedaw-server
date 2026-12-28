import type { auth } from "../config/auth.js";

/**
 * The Better Auth session verified for the current request.
 *
 * Derived directly from the configured Better Auth instance so the shape
 * always matches what `auth.api.getSession()` actually returns (including
 * the custom `role` field declared in `src/config/auth.ts`).
 */
export type AuthSession = NonNullable<
  Awaited<ReturnType<typeof auth.api.getSession>>
>;

declare global {
  namespace Express {
    interface Request {
      /**
       * Populated by the `requireAuth` middleware once Better Auth has
       * resolved a valid session for the request. Absent otherwise.
       */
      authSession?: AuthSession;
    }
  }
}
