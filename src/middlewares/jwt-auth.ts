import { ObjectId } from "mongodb";
import {
  createLocalJWKSet,
  jwtVerify,
  errors as joseErrors,
  type JSONWebKeySet,
  type JWTVerifyGetKey,
} from "jose";
import { getDB } from "../config/database.js";
import type { AuthSession } from "../types/express.js";
import { USER_ROLES, type UserRole } from "../types/admin.js";

const USER_COLLECTION = "user";

/** 24 hex chars — stricter than `ObjectId.isValid`, which also accepts 12-byte strings. */
const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;

/** Asymmetric JWS algorithms accepted from Better Auth's JWKS (never `none` or `HS*`). */
const ALLOWED_JWT_ALGORITHMS = [
  "EdDSA",
  "ES256",
  "ES512",
  "PS256",
  "RS256",
] as const;

const DEFAULT_JWKS_REFRESH_COOLDOWN_MS = 10_000;

/**
 * Error thrown when Bearer JWT extraction, verification, or user lookup fails
 * with a known HTTP status (`401` or `403`).
 */
export class JwtAuthError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "JwtAuthError";
    this.status = status;
  }
}

/** Result of inspecting the incoming `Authorization` header. */
export type BearerHeaderResult =
  | { readonly present: false }
  | { readonly present: true; readonly token: string | null };

/** Verified standard claims extracted from a cryptographically valid JWT. */
export type VerifiedJwtClaims = {
  readonly sub: string;
  readonly exp: number;
  readonly iat?: number;
  readonly jti?: string;
};

/** Safe subset of a MongoDB `user` document needed for auth and RBAC. */
export type AuthUserRecord = {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly image: string | null;
  readonly emailVerified: boolean;
  readonly role: UserRole;
  readonly isBanned: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

type UserDocumentShape = {
  _id: ObjectId;
  name?: unknown;
  email?: unknown;
  image?: unknown;
  emailVerified?: unknown;
  role?: unknown;
  isBanned?: unknown;
  banned?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
};

export type JwtVerifierConfig = {
  readonly getJwks: () => Promise<JSONWebKeySet>;
  readonly issuer: string;
  readonly audience: string;
  readonly refreshCooldownMs?: number;
  readonly now?: () => number;
};

export type JwtVerifier = (token: string) => Promise<VerifiedJwtClaims>;

/**
 * Inspects an HTTP `Authorization` header for a Bearer token.
 *
 * Distinguishes between "no Bearer header sent" (allows session-cookie
 * fallback) and "malformed Bearer header sent" (`token: null`, which must
 * return `401` and never fall back to session cookies).
 */
export function extractBearerToken(
  header: string | string[] | undefined
): BearerHeaderResult {
  if (header === undefined) {
    return { present: false };
  }

  if (Array.isArray(header)) {
    const hasBearer = header.some((value) => /^bearer\b/i.test(value.trim()));
    return hasBearer ? { present: true, token: null } : { present: false };
  }

  const trimmed = header.trim();
  if (!/^bearer\b/i.test(trimmed)) {
    return { present: false };
  }

  const match = /^bearer\s+(\S+)$/i.exec(trimmed);
  if (!match || !match[1]) {
    return { present: true, token: null };
  }

  return { present: true, token: match[1] };
}

function isValidRole(value: unknown): value is UserRole {
  return (
    typeof value === "string" &&
    (USER_ROLES as readonly string[]).includes(value)
  );
}

function toDate(value: unknown): Date {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value;
  }
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return new Date(0);
}

/**
 * Loads the current user document from MongoDB so authorization always uses
 * the live database role and respects deletions or bans immediately — never
 * trusting stale or unverified JWT claims.
 */
export async function findUserForAuth(
  userId: string
): Promise<AuthUserRecord | null> {
  if (!OBJECT_ID_PATTERN.test(userId)) {
    return null;
  }

  const document = await getDB()
    .collection<UserDocumentShape>(USER_COLLECTION)
    .findOne(
      { _id: new ObjectId(userId) },
      {
        projection: {
          name: 1,
          email: 1,
          image: 1,
          emailVerified: 1,
          role: 1,
          isBanned: 1,
          banned: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      }
    );

  if (!document) {
    return null;
  }

  if (typeof document.email !== "string" || typeof document.name !== "string") {
    return null;
  }

  const role: UserRole = isValidRole(document.role) ? document.role : "buyer";
  const isBanned = document.isBanned === true || document.banned === true;

  return {
    id: document._id.toHexString(),
    name: document.name,
    email: document.email,
    image: typeof document.image === "string" ? document.image : null,
    emailVerified: document.emailVerified === true,
    role,
    isBanned,
    createdAt: toDate(document.createdAt),
    updatedAt: toDate(document.updatedAt),
  };
}

/**
 * Creates a reusable Bearer JWT verifier backed by Better Auth's JWKS.
 *
 * Strictly validates the cryptographic signature (asymmetric algorithms only),
 * `issuer`, `audience`, `exp`, and a non-empty `sub` claim. If verification
 * encounters an unknown `kid`, the JWKS cache is refreshed at most once per
 * cooldown window to support key rotation without enabling DoS spam.
 */
export function createJwtVerifier(config: JwtVerifierConfig): JwtVerifier {
  const {
    getJwks,
    issuer,
    audience,
    refreshCooldownMs = DEFAULT_JWKS_REFRESH_COOLDOWN_MS,
    now = () => Date.now(),
  } = config;

  if (!issuer || !audience) {
    throw new Error("JWT issuer and audience are required for verification.");
  }

  let cachedKeySet: JWTVerifyGetKey | null = null;
  let lastLoadedAt = 0;

  async function loadKeySet(forceRefresh: boolean): Promise<JWTVerifyGetKey> {
    if (!forceRefresh && cachedKeySet !== null) {
      return cachedKeySet;
    }

    const jwks = await getJwks();
    if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length === 0) {
      throw new JwtAuthError(401, "Invalid or expired authentication token.");
    }

    cachedKeySet = createLocalJWKSet(jwks);
    lastLoadedAt = now();
    return cachedKeySet;
  }

  async function verifyWithKeySet(
    token: string,
    keySet: JWTVerifyGetKey
  ): Promise<VerifiedJwtClaims> {
    const { payload } = await jwtVerify(token, keySet, {
      issuer,
      audience,
      algorithms: [...ALLOWED_JWT_ALGORITHMS],
      currentDate: new Date(now()),
    });

    if (typeof payload.sub !== "string" || payload.sub.trim().length === 0) {
      throw new JwtAuthError(401, "Invalid authentication token.");
    }

    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
      throw new JwtAuthError(401, "Invalid authentication token.");
    }

    return {
      sub: payload.sub,
      exp: payload.exp,
      iat:
        typeof payload.iat === "number" && Number.isFinite(payload.iat)
          ? payload.iat
          : undefined,
      jti: typeof payload.jti === "string" ? payload.jti : undefined,
    };
  }

  return async (token: string): Promise<VerifiedJwtClaims> => {
    try {
      const keySet = await loadKeySet(false);
      return await verifyWithKeySet(token, keySet);
    } catch (error) {
      if (
        error instanceof joseErrors.JWKSNoMatchingKey &&
        now() - lastLoadedAt >= refreshCooldownMs
      ) {
        try {
          const refreshedKeySet = await loadKeySet(true);
          return await verifyWithKeySet(token, refreshedKeySet);
        } catch (refreshError) {
          if (refreshError instanceof JwtAuthError) {
            throw refreshError;
          }
          throw new JwtAuthError(401, "Invalid or expired authentication token.");
        }
      }

      if (error instanceof JwtAuthError) {
        throw error;
      }

      throw new JwtAuthError(401, "Invalid or expired authentication token.");
    }
  };
}

/**
 * Builds an `AuthSession`-compatible object from a verified JWT and the fresh
 * MongoDB user record. The raw JWT is intentionally never stored on `session`.
 */
export function buildSessionFromUser(
  user: AuthUserRecord,
  claims: VerifiedJwtClaims
): AuthSession {
  const issuedAt =
    claims.iat !== undefined ? new Date(claims.iat * 1000) : new Date();

  return {
    session: {
      id: claims.jti ?? `jwt:${user.id}`,
      userId: user.id,
      token: "",
      expiresAt: new Date(claims.exp * 1000),
      createdAt: issuedAt,
      updatedAt: issuedAt,
      ipAddress: null,
      userAgent: null,
    },
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      image: user.image,
      emailVerified: user.emailVerified,
      role: user.role,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    },
  };
}
