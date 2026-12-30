
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { jwt } from "better-auth/plugins";
import { client, getDB } from "./database.js";
import { resolveSessionCookieAttributes } from "./session-cookie.js";

const secret = process.env.BETTER_AUTH_SECRET;
const baseURL = process.env.BETTER_AUTH_URL;

if (!secret) {
  throw new Error("BETTER_AUTH_SECRET is missing from environment variables.");
}

if (!baseURL) {
  throw new Error("BETTER_AUTH_URL is missing from environment variables.");
}

const normalizedBaseURL = baseURL.trim().replace(/\/+$/, "");

/** Canonical JWT issuer and audience claims shared by issuance and verification. */
export const JWT_ISSUER = normalizedBaseURL;
export const JWT_AUDIENCE = normalizedBaseURL;

function buildTrustedOrigins(): string[] {
  const candidates = [process.env.CLIENT_URL, "http://localhost:3000"];
  const origins = new Set<string>();

  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const normalized = candidate.trim().replace(/\/+$/, "");
    if (normalized.length > 0) {
      origins.add(normalized);
    }
  }

  return Array.from(origins);
}

/**
 * `SameSite=None; Secure` when the frontend and the API are on different
 * sites (production: vercel.app → onrender.com), so the session cookie is
 * stored and sent back on cross-site `credentials: "include"` requests.
 * Same-site deployments keep Better Auth's `Lax` default. See
 * `session-cookie.ts` for the reasoning.
 */
const sessionCookieAttributes = resolveSessionCookieAttributes(
  normalizedBaseURL,
  process.env.CLIENT_URL
);

export const auth = betterAuth({
  database: mongodbAdapter(getDB(), {
    client,
  }),

  secret,

  baseURL: normalizedBaseURL,

  trustedOrigins: buildTrustedOrigins(),

  ...(sessionCookieAttributes
    ? {
        advanced: {
          defaultCookieAttributes: sessionCookieAttributes,
        },
      }
    : {}),

  emailAndPassword: {
    enabled: true,
  },

  plugins: [
    jwt({
      jwt: {
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        expirationTime: "15m",
      },
    }),
  ],

  user: {
    additionalFields: {
      role: {
        type: ["buyer", "seller", "admin"],
        required: false,
        defaultValue: "buyer",
        input: false,
      },
    },
  },
});
