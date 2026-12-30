import { describe, expect, it } from "vitest";
import { resolveSessionCookieAttributes } from "../src/config/session-cookie.js";

const LOCAL_BASE = "http://localhost:5000";
const LOCAL_CLIENT = "http://localhost:3000";
// Production shapes as actually observed: Render runs with a localhost
// BETTER_AUTH_URL today, and the frontend is a different site entirely.
const RENDER_BASE = "http://localhost:5000";
const VERCEL_CLIENT = "https://bechedaw-client-chi.vercel.app";
// The shape once BETTER_AUTH_URL is corrected to the public Render URL.
const RENDER_PUBLIC_BASE = "https://bechedaw-server-lox3.onrender.com";

describe("resolveSessionCookieAttributes", () => {
  it("keeps Better Auth's default for same-site localhost (ports differ)", () => {
    expect(resolveSessionCookieAttributes(LOCAL_BASE, LOCAL_CLIENT)).toBeUndefined();
  });

  it("keeps the default when the client is the auth origin itself", () => {
    expect(resolveSessionCookieAttributes(LOCAL_BASE, LOCAL_BASE)).toBeUndefined();
  });

  it("forces SameSite=None; Secure for the production cross-site pair", () => {
    expect(resolveSessionCookieAttributes(RENDER_BASE, VERCEL_CLIENT)).toEqual({
      sameSite: "none",
      secure: true,
    });
  });

  it("still forces cross-site cookies once the base URL is the public https URL", () => {
    expect(
      resolveSessionCookieAttributes(RENDER_PUBLIC_BASE, VERCEL_CLIENT)
    ).toEqual({ sameSite: "none", secure: true });
  });

  it("treats a scheme change on the same host as cross-site", () => {
    expect(
      resolveSessionCookieAttributes("https://localhost:5000", "http://localhost:3000")
    ).toEqual({ sameSite: "none", secure: true });
  });

  it("keeps the default when CLIENT_URL is missing or empty", () => {
    expect(resolveSessionCookieAttributes(RENDER_BASE, undefined)).toBeUndefined();
    expect(resolveSessionCookieAttributes(RENDER_BASE, null)).toBeUndefined();
    expect(resolveSessionCookieAttributes(RENDER_BASE, "   ")).toBeUndefined();
  });

  it("keeps the default for unparseable input instead of guessing", () => {
    expect(resolveSessionCookieAttributes("not-a-url", VERCEL_CLIENT)).toBeUndefined();
    expect(resolveSessionCookieAttributes(LOCAL_BASE, "also not a url")).toBeUndefined();
  });
});
