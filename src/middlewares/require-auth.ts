import type { NextFunction, Request, RequestHandler, Response } from "express";
import { fromNodeHeaders } from "better-auth/node";
import type { auth } from "../config/auth.js";
import {
  JwtAuthError,
  buildSessionFromUser,
  createJwtVerifier,
  extractBearerToken,
  findUserForAuth,
  type AuthUserRecord,
  type JwtVerifier,
} from "./jwt-auth.js";

/** Injectable collaborators so tests can verify JWT/session rules without a live DB. */
export type RequireAuthOptions = {
  readonly verifyJwt?: JwtVerifier;
  readonly findUserById?: (userId: string) => Promise<AuthUserRecord | null>;
  readonly issuer?: string;
  readonly audience?: string;
};

function resolveConfiguredIssuer(authInstance: typeof auth): string {
  const baseURL = authInstance.options.baseURL;
  if (typeof baseURL === "string" && baseURL.trim().length > 0) {
    return baseURL.trim().replace(/\/+$/, "");
  }
  const envURL = process.env.BETTER_AUTH_URL;
  if (typeof envURL === "string" && envURL.trim().length > 0) {
    return envURL.trim().replace(/\/+$/, "");
  }
  throw new Error("BETTER_AUTH_URL is required for JWT verification.");
}

/**
 * Middleware factory implementing dual authentication:
 *
 * 1. If an `Authorization: Bearer ...` header is present, the JWT is strictly
 *    verified against Better Auth's JWKS (signature, issuer, audience, exp).
 *    Any malformed, invalid, or expired token returns `401` immediately and
 *    **never** falls back to cookie-session authentication.
 * 2. If no Bearer header is present, existing Better Auth session-cookie
 *    authentication is used.
 *
 * In both paths, the current user record is loaded from MongoDB so deleted or
 * banned users are rejected immediately and `req.authSession.user.role` always
 * reflects the live database role rather than stale token claims.
 *
 * @param authInstance The configured Better Auth instance from `src/config/auth.ts`.
 * @param options Optional collaborators used by tests.
 * @returns An Express middleware resolving to `401` (unauthenticated/deleted)
 *          or `403` (banned).
 */
export function requireAuth(
  authInstance: typeof auth,
  options: RequireAuthOptions = {}
): RequestHandler {
  const findUserById = options.findUserById ?? findUserForAuth;
  const verifyJwt: JwtVerifier =
    options.verifyJwt ??
    createJwtVerifier({
      getJwks: () => authInstance.api.getJwks(),
      issuer: options.issuer ?? resolveConfiguredIssuer(authInstance),
      audience: options.audience ?? resolveConfiguredIssuer(authInstance),
    });

  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const bearer = extractBearerToken(req.headers.authorization);

      if (bearer.present) {
        if (bearer.token === null) {
          res.status(401).json({
            success: false,
            message: "Invalid authentication token.",
          });
          return;
        }

        let claims;
        try {
          claims = await verifyJwt(bearer.token);
        } catch (error) {
          if (error instanceof JwtAuthError) {
            res.status(error.status).json({
              success: false,
              message: error.message,
            });
            return;
          }
          res.status(401).json({
            success: false,
            message: "Invalid or expired authentication token.",
          });
          return;
        }

        const user = await findUserById(claims.sub);
        if (!user) {
          res.status(401).json({
            success: false,
            message: "Authentication required.",
          });
          return;
        }

        if (user.isBanned) {
          res.status(403).json({
            success: false,
            message: "Your account has been suspended.",
          });
          return;
        }

        req.authSession = buildSessionFromUser(user, claims);
        next();
        return;
      }

      // No Bearer header present — preserve existing session-cookie auth.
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

      const user = await findUserById(session.user.id);
      if (!user) {
        res.status(401).json({
          success: false,
          message: "Authentication required.",
        });
        return;
      }

      if (user.isBanned) {
        res.status(403).json({
          success: false,
          message: "Your account has been suspended.",
        });
        return;
      }

      req.authSession = {
        ...session,
        user: {
          ...session.user,
          name: user.name,
          email: user.email,
          image: user.image,
          emailVerified: user.emailVerified,
          role: user.role,
          createdAt: user.createdAt,
          updatedAt: user.updatedAt,
        },
      };
      next();
    } catch (error) {
      // Unexpected failures belong to Express' error handling pipeline.
      next(error);
    }
  };
}
