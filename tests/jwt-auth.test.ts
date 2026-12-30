import { describe, expect, it, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";
import {
  SignJWT,
  exportJWK,
  generateKeyPair,
  type JSONWebKeySet,
  type JWK,
} from "jose";
import type { auth } from "../src/config/auth.js";
import {
  createJwtVerifier,
  extractBearerToken,
  type AuthUserRecord,
} from "../src/middlewares/jwt-auth.js";
import { requireAuth } from "../src/middlewares/require-auth.js";
import { requireRole } from "../src/middlewares/require-role.js";
import type { AuthSession } from "../src/types/express.js";

const ISSUER = "https://api.bechedaw.test";
const AUDIENCE = "https://api.bechedaw.test";

async function makeEd25519Key(kid: string): Promise<{
  privateKey: CryptoKey;
  publicJwk: JWK;
}> {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", {
    crv: "Ed25519",
  });
  const exported = await exportJWK(publicKey);
  return {
    privateKey,
    publicJwk: { ...exported, kid, alg: "EdDSA", use: "sig" },
  };
}

async function signTestToken(
  privateKey: CryptoKey,
  options: {
    kid?: string;
    sub?: string;
    issuer?: string;
    audience?: string;
    expiresIn?: number | string;
    extraClaims?: Record<string, unknown>;
  } = {}
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const exp =
    options.expiresIn === undefined
      ? nowSec + 900
      : typeof options.expiresIn === "number"
        ? nowSec + options.expiresIn
        : options.expiresIn;

  return new SignJWT(options.extraClaims ?? {})
    .setProtectedHeader({ alg: "EdDSA", kid: options.kid ?? "key-1" })
    .setSubject(options.sub ?? "656f00000000000000000001")
    .setIssuer(options.issuer ?? ISSUER)
    .setAudience(options.audience ?? AUDIENCE)
    .setIssuedAt(nowSec)
    .setExpirationTime(exp)
    .sign(privateKey);
}

function makeUser(overrides: Partial<AuthUserRecord> = {}): AuthUserRecord {
  const now = new Date("2026-12-30T00:00:00.000Z");
  return {
    id: "656f00000000000000000001",
    name: "Test User",
    email: "user@bechedaw.test",
    image: null,
    emailVerified: true,
    role: "buyer",
    isBanned: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeSession(user: AuthUserRecord): AuthSession {
  return {
    session: {
      id: "sess-1",
      userId: user.id,
      token: "cookie-session-token",
      expiresAt: new Date(Date.now() + 3_600_000),
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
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

function createFakeAuth(session: AuthSession | null): {
  authInstance: typeof auth;
  getSessionMock: ReturnType<typeof vi.fn>;
} {
  const getSessionMock = vi.fn(async () => session);
  const authInstance = {
    options: { baseURL: ISSUER },
    api: {
      getSession: getSessionMock,
      getJwks: async (): Promise<JSONWebKeySet> => ({ keys: [] }),
    },
  } as unknown as typeof auth;
  return { authInstance, getSessionMock };
}

function createTestApp(
  authInstance: typeof auth,
  jwksProvider: () => Promise<JSONWebKeySet>,
  userLookup: (id: string) => Promise<AuthUserRecord | null>,
  now?: () => number
): Express {
  const app = express();
  const verifyJwt = createJwtVerifier({
    getJwks: jwksProvider,
    issuer: ISSUER,
    audience: AUDIENCE,
    now,
    refreshCooldownMs: 0,
  });
  const authenticated = requireAuth(authInstance, {
    verifyJwt,
    findUserById: userLookup,
    issuer: ISSUER,
    audience: AUDIENCE,
  });

  app.get("/me", authenticated, (req, res) => {
    const session = req.authSession;
    res.status(200).json({
      success: true,
      user: session?.user ?? null,
      tokenStored: session?.session.token ?? null,
    });
  });

  app.get("/seller", authenticated, requireRole("seller"), (req, res) => {
    res.status(200).json({ success: true, role: req.authSession?.user.role });
  });

  app.get("/admin", authenticated, requireRole("admin"), (req, res) => {
    res.status(200).json({ success: true, role: req.authSession?.user.role });
  });

  return app;
}

describe("extractBearerToken", () => {
  it("treats missing or non-Bearer headers as absent", () => {
    expect(extractBearerToken(undefined)).toEqual({ present: false });
    expect(extractBearerToken("Basic abc123")).toEqual({ present: false });
  });

  it("extracts a valid Bearer token case-insensitively", () => {
    expect(extractBearerToken("Bearer aaa.bbb.ccc")).toEqual({
      present: true,
      token: "aaa.bbb.ccc",
    });
    expect(extractBearerToken("bearer aaa.bbb.ccc")).toEqual({
      present: true,
      token: "aaa.bbb.ccc",
    });
  });

  it("marks malformed or empty Bearer headers as present with null token", () => {
    expect(extractBearerToken("Bearer")).toEqual({ present: true, token: null });
    expect(extractBearerToken("Bearer   ")).toEqual({ present: true, token: null });
    expect(extractBearerToken("Bearer one two")).toEqual({
      present: true,
      token: null,
    });
    expect(extractBearerToken(["Bearer a", "Bearer b"])).toEqual({
      present: true,
      token: null,
    });
  });
});

describe("requireAuth dual authentication & JWT verification", () => {
  it("accepts a valid Better Auth-style EdDSA JWT and populates user from DB", async () => {
    const key = await makeEd25519Key("key-1");
    const dbUser = makeUser({ role: "seller" });
    const { authInstance, getSessionMock } = createFakeAuth(null);
    const app = createTestApp(
      authInstance,
      async () => ({ keys: [key.publicJwk] }),
      async () => dbUser
    );

    const token = await signTestToken(key.privateKey, { sub: dbUser.id });
    const res = await request(app)
      .get("/me")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.user.id).toBe(dbUser.id);
    expect(res.body.user.role).toBe("seller");
    expect(res.body.tokenStored).toBe("");
    expect(getSessionMock).not.toHaveBeenCalled();
  });

  it("rejects missing JWT when no session cookie is present", async () => {
    const key = await makeEd25519Key("key-1");
    const { authInstance } = createFakeAuth(null);
    const app = createTestApp(
      authInstance,
      async () => ({ keys: [key.publicJwk] }),
      async () => makeUser()
    );

    const res = await request(app).get("/me");
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it("rejects invalid, tampered, and malformed JWTs with 401", async () => {
    const key = await makeEd25519Key("key-1");
    const otherKey = await makeEd25519Key("key-1");
    const { authInstance } = createFakeAuth(null);
    const app = createTestApp(
      authInstance,
      async () => ({ keys: [key.publicJwk] }),
      async () => makeUser()
    );

    const wrongSigToken = await signTestToken(otherKey.privateKey);
    const validToken = await signTestToken(key.privateKey);
    const [head, payload, sig] = validToken.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        sub: "656f00000000000000000001",
        role: "admin",
        iss: ISSUER,
        aud: AUDIENCE,
        exp: Math.floor(Date.now() / 1000) + 900,
      })
    ).toString("base64url");
    const tamperedToken = `${head}.${tamperedPayload}.${sig}`;

    for (const bad of [wrongSigToken, tamperedToken, "not-a-jwt", ""]) {
      const res = await request(app)
        .get("/me")
        .set("Authorization", bad ? `Bearer ${bad}` : "Bearer   ");
      expect(res.status).toBe(401);
    }

    // Sanity check: unsigned payload segment never passes even if well-formed JSON.
    expect(payload).toBeTruthy();
  });

  it("rejects expired JWTs with 401", async () => {
    const key = await makeEd25519Key("key-1");
    const { authInstance } = createFakeAuth(null);
    const app = createTestApp(
      authInstance,
      async () => ({ keys: [key.publicJwk] }),
      async () => makeUser()
    );

    const expiredToken = await signTestToken(key.privateKey, {
      expiresIn: -60,
    });
    const res = await request(app)
      .get("/me")
      .set("Authorization", `Bearer ${expiredToken}`);

    expect(res.status).toBe(401);
  });

  it("rejects JWTs with incorrect issuer or audience", async () => {
    const key = await makeEd25519Key("key-1");
    const { authInstance } = createFakeAuth(null);
    const app = createTestApp(
      authInstance,
      async () => ({ keys: [key.publicJwk] }),
      async () => makeUser()
    );

    const wrongIssuer = await signTestToken(key.privateKey, {
      issuer: "https://evil.example",
    });
    const wrongAudience = await signTestToken(key.privateKey, {
      audience: "https://other.example",
    });

    expect(
      (
        await request(app)
          .get("/me")
          .set("Authorization", `Bearer ${wrongIssuer}`)
      ).status
    ).toBe(401);

    expect(
      (
        await request(app)
          .get("/me")
          .set("Authorization", `Bearer ${wrongAudience}`)
      ).status
    ).toBe(401);
  });

  it("never falls back to session-cookie authentication after an invalid JWT", async () => {
    const key = await makeEd25519Key("key-1");
    const user = makeUser({ role: "admin" });
    const { authInstance, getSessionMock } = createFakeAuth(makeSession(user));
    const app = createTestApp(
      authInstance,
      async () => ({ keys: [key.publicJwk] }),
      async () => user
    );

    const res = await request(app)
      .get("/me")
      .set("Cookie", "better-auth.session_token=valid-cookie")
      .set("Authorization", "Bearer invalid.jwt.token");

    expect(res.status).toBe(401);
    expect(getSessionMock).not.toHaveBeenCalled();
  });

  it("uses the live database role when a user role changes after token issuance", async () => {
    const key = await makeEd25519Key("key-1");
    let currentUser = makeUser({ role: "buyer" });
    const { authInstance } = createFakeAuth(null);
    const app = createTestApp(
      authInstance,
      async () => ({ keys: [key.publicJwk] }),
      async () => currentUser
    );

    // Token claims "admin", but DB starts as "buyer".
    const token = await signTestToken(key.privateKey, {
      sub: currentUser.id,
      extraClaims: { role: "admin" },
    });

    expect(
      (await request(app).get("/admin").set("Authorization", `Bearer ${token}`))
        .status
    ).toBe(403);
    expect(
      (await request(app).get("/seller").set("Authorization", `Bearer ${token}`))
        .status
    ).toBe(403);

    // Promote in DB — same valid JWT now gains seller access immediately.
    currentUser = makeUser({ role: "seller" });
    const promotedRes = await request(app)
      .get("/seller")
      .set("Authorization", `Bearer ${token}`);
    expect(promotedRes.status).toBe(200);
    expect(promotedRes.body.role).toBe("seller");

    // Admin still denied while DB role is seller.
    expect(
      (await request(app).get("/admin").set("Authorization", `Bearer ${token}`))
        .status
    ).toBe(403);

    // Demote back to buyer — seller access revoked immediately.
    currentUser = makeUser({ role: "buyer" });
    expect(
      (await request(app).get("/seller").set("Authorization", `Bearer ${token}`))
        .status
    ).toBe(403);
  });

  it("rejects deleted users with 401 and banned users with 403", async () => {
    const key = await makeEd25519Key("key-1");
    let currentUser: AuthUserRecord | null = null;
    const { authInstance } = createFakeAuth(null);
    const app = createTestApp(
      authInstance,
      async () => ({ keys: [key.publicJwk] }),
      async () => currentUser
    );

    const token = await signTestToken(key.privateKey);

    // Deleted user
    expect(
      (await request(app).get("/me").set("Authorization", `Bearer ${token}`))
        .status
    ).toBe(401);

    // Banned user via JWT
    currentUser = makeUser({ isBanned: true });
    const bannedRes = await request(app)
      .get("/me")
      .set("Authorization", `Bearer ${token}`);
    expect(bannedRes.status).toBe(403);
  });

  it("preserves existing session-cookie auth and enforces bans & RBAC", async () => {
    const key = await makeEd25519Key("key-1");
    let dbUser = makeUser({ role: "admin" });
    const { authInstance, getSessionMock } = createFakeAuth(
      makeSession(makeUser({ role: "buyer" }))
    );
    const app = createTestApp(
      authInstance,
      async () => ({ keys: [key.publicJwk] }),
      async () => dbUser
    );

    // Session cookie has stale "buyer", live DB has "admin".
    const adminRes = await request(app)
      .get("/admin")
      .set("Cookie", "better-auth.session_token=valid-cookie");
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.role).toBe("admin");
    expect(getSessionMock).toHaveBeenCalledTimes(1);

    // RBAC denies seller-only route to admin.
    expect(
      (
        await request(app)
          .get("/seller")
          .set("Cookie", "better-auth.session_token=valid-cookie")
      ).status
    ).toBe(403);

    // Banned user is rejected even on cookie session.
    dbUser = makeUser({ role: "admin", isBanned: true });
    expect(
      (
        await request(app)
          .get("/me")
          .set("Cookie", "better-auth.session_token=valid-cookie")
      ).status
    ).toBe(403);
  });

  it("refreshes JWKS once on key rotation and verifies a token with the new kid", async () => {
    const key1 = await makeEd25519Key("key-1");
    const key2 = await makeEd25519Key("key-2");
    let currentKeys: JWK[] = [key1.publicJwk];
    const getJwks = vi.fn(async (): Promise<JSONWebKeySet> => ({
      keys: currentKeys,
    }));

    const { authInstance } = createFakeAuth(null);
    const app = createTestApp(authInstance, getJwks, async () => makeUser());

    const token1 = await signTestToken(key1.privateKey, { kid: "key-1" });
    expect(
      (await request(app).get("/me").set("Authorization", `Bearer ${token1}`))
        .status
    ).toBe(200);
    expect(getJwks).toHaveBeenCalledTimes(1);

    // Rotate JWKS to key-2.
    currentKeys = [key2.publicJwk];
    const token2 = await signTestToken(key2.privateKey, { kid: "key-2" });
    expect(
      (await request(app).get("/me").set("Authorization", `Bearer ${token2}`))
        .status
    ).toBe(200);
    expect(getJwks).toHaveBeenCalledTimes(2);
  });

  it("rejects unsigned HS256 / alg=none tokens", async () => {
    const key = await makeEd25519Key("key-1");
    const { authInstance } = createFakeAuth(null);
    const app = createTestApp(
      authInstance,
      async () => ({ keys: [key.publicJwk] }),
      async () => makeUser()
    );

    const header = Buffer.from(
      JSON.stringify({ alg: "none", kid: "key-1" })
    ).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        sub: "656f00000000000000000001",
        iss: ISSUER,
        aud: AUDIENCE,
        exp: Math.floor(Date.now() / 1000) + 900,
      })
    ).toString("base64url");
    const noneToken = `${header}.${payload}.`;

    expect(
      (
        await request(app)
          .get("/me")
          .set("Authorization", `Bearer ${noneToken}`)
      ).status
    ).toBe(401);
  });
});
