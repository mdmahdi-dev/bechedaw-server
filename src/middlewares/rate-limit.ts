import type { NextFunction, Request, RequestHandler, Response } from "express";

/** Options for {@link createRateLimiter}. */
export type RateLimiterOptions = {
  /** Requests allowed per window, per client. Must be >= 1. */
  max: number;
  /** Window length in milliseconds. Must be >= 1. */
  windowMs: number;
  /** Clock source, injectable so tests never have to wait in real time. */
  now?: () => number;
};

type WindowEntry = {
  count: number;
  resetAt: number;
};

/**
 * Fixed-window in-memory rate limiter.
 *
 * Keys on the client IP (`req.ip`, which honours `X-Forwarded-For` only when
 * Express' `trust proxy` is configured — see the deployment notes). Expired
 * windows are pruned on every request so the map cannot grow without bound.
 *
 * The clock is injectable (`options.now`) which makes window rollover fully
 * testable without sleeping.
 *
 * @param options Window size, allowed count and optional clock.
 * @returns An Express middleware answering `429` with `Retry-After` once the
 *   window budget is exhausted.
 */
export function createRateLimiter(options: RateLimiterOptions): RequestHandler {
  const { max, windowMs } = options;
  const now = options.now ?? Date.now;
  const windows = new Map<string, WindowEntry>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.ip ?? req.socket.remoteAddress ?? "unknown";
    const current = now();

    // Drop expired entries before touching the map so memory stays bounded
    // by the number of *active* clients, not every client ever seen.
    for (const [entryKey, entry] of windows) {
      if (entry.resetAt <= current) {
        windows.delete(entryKey);
      }
    }

    const existing = windows.get(key);
    if (existing === undefined || existing.resetAt <= current) {
      windows.set(key, { count: 1, resetAt: current + windowMs });
      next();
      return;
    }

    existing.count += 1;
    if (existing.count <= max) {
      next();
      return;
    }

    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((existing.resetAt - current) / 1000)
    );
    res.setHeader("Retry-After", String(retryAfterSeconds));
    res.status(429).json({
      success: false,
      message: "Too many requests. Please try again later.",
    });
  };
}
