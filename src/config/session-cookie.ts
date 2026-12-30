/**
 * Cross-site session-cookie attributes for Better Auth.
 *
 * The production frontend (https://bechedaw-client-chi.vercel.app) and the
 * API (https://bechedaw-server-lox3.onrender.com) live on different sites.
 * Browsers only store and resend a `Set-Cookie` session cookie on
 * cross-site `fetch(..., { credentials: "include" })` requests when it is
 * `SameSite=None; Secure`. With Better Auth's `SameSite=Lax` default the
 * cookie is never attached in production, so `GET /api/auth/get-session`
 * always answers `null` and the header never sees the logged-in user.
 *
 * Same-site deployments (localhost:3000 → localhost:5000) keep Better
 * Auth's `Lax` default so local development is unchanged.
 */

/** Attributes that make the session cookie usable cross-site. */
export type CrossSiteSessionCookieAttributes = {
  readonly sameSite: "none";
  readonly secure: true;
};

/**
 * Decides the session-cookie attributes for a deployment.
 *
 * Returns `SameSite=None; Secure` when the client URL and the auth base
 * URL are *not* same-site — i.e. their scheme or hostname differs (ports
 * do not matter, matching the browser's same-site rules) — so the cookie
 * survives cross-site XHR from the frontend. Returns `undefined` to keep
 * Better Auth's defaults (`SameSite=Lax`, `Secure` derived from the base
 * URL) when both live on the same site or the input cannot be parsed.
 *
 * @param authBaseURL Better Auth's `baseURL` (`BETTER_AUTH_URL`).
 * @param clientURL The trusted frontend origin (`CLIENT_URL`), if set.
 */
export function resolveSessionCookieAttributes(
  authBaseURL: string,
  clientURL: string | undefined | null
): CrossSiteSessionCookieAttributes | undefined {
  if (!clientURL) {
    return undefined;
  }

  let base: URL;
  let client: URL;
  try {
    base = new URL(authBaseURL);
    client = new URL(clientURL);
  } catch {
    // Malformed input keeps today's behaviour instead of guessing.
    return undefined;
  }

  const sameSite =
    base.protocol === client.protocol && base.hostname === client.hostname;

  return sameSite ? undefined : { sameSite: "none", secure: true };
}
