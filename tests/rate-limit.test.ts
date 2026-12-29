import { describe, expect, it } from "vitest";
import type { Request, Response } from "express";
import { createRateLimiter } from "../src/middlewares/rate-limit.js";

/** Mutable clock so window rollover is tested without real waiting. */
function createClock(start: number): {
  now: () => number;
  advance: (ms: number) => void;
} {
  let value = start;
  return {
    now: () => value,
    advance: (ms: number) => {
      value += ms;
    },
  };
}

function createRequest(ip: string): Request {
  return { ip, socket: { remoteAddress: ip } } as unknown as Request;
}

type ResponseState = {
  statusCode: number | null;
  body: unknown;
  headers: Record<string, string>;
};

function createResponse(): { res: Response; state: ResponseState } {
  const state: ResponseState = {
    statusCode: null,
    body: null,
    headers: {},
  };
  const res = {
    status(code: number): typeof res {
      state.statusCode = code;
      return res;
    },
    json(payload: unknown): typeof res {
      state.body = payload;
      return res;
    },
    setHeader(name: string, value: string): typeof res {
      state.headers[name] = value;
      return res;
    },
  } as unknown as Response;
  return { res, state };
}

function run(
  limiter: ReturnType<typeof createRateLimiter>,
  ip: string
): { nextCalled: boolean; state: ResponseState } {
  let nextCalled = false;
  const { res, state } = createResponse();
  limiter(createRequest(ip), res, (): void => {
    nextCalled = true;
  });
  return { nextCalled, state };
}

describe("createRateLimiter", () => {
  it("allows requests up to the maximum within the window", () => {
    const clock = createClock(1_000_000);
    const limiter = createRateLimiter({ max: 3, windowMs: 60_000, now: clock.now });

    expect(run(limiter, "1.1.1.1").nextCalled).toBe(true);
    expect(run(limiter, "1.1.1.1").nextCalled).toBe(true);
    expect(run(limiter, "1.1.1.1").nextCalled).toBe(true);
  });

  it("answers 429 with Retry-After once the maximum is exceeded", () => {
    const clock = createClock(1_000_000);
    const limiter = createRateLimiter({ max: 2, windowMs: 60_000, now: clock.now });

    run(limiter, "1.1.1.1");
    run(limiter, "1.1.1.1");
    const blocked = run(limiter, "1.1.1.1");

    expect(blocked.nextCalled).toBe(false);
    expect(blocked.state.statusCode).toBe(429);
    expect(blocked.state.headers["Retry-After"]).toBe("60");
    expect(blocked.state.body).toEqual({
      success: false,
      message: "Too many requests. Please try again later.",
    });
  });

  it("does not leak the blocking state to other clients", () => {
    const clock = createClock(1_000_000);
    const limiter = createRateLimiter({ max: 1, windowMs: 60_000, now: clock.now });

    run(limiter, "1.1.1.1");
    expect(run(limiter, "1.1.1.1").nextCalled).toBe(false);
    expect(run(limiter, "2.2.2.2").nextCalled).toBe(true);
  });

  it("resets the budget once the window has elapsed", () => {
    const clock = createClock(1_000_000);
    const limiter = createRateLimiter({ max: 1, windowMs: 60_000, now: clock.now });

    expect(run(limiter, "1.1.1.1").nextCalled).toBe(true);
    expect(run(limiter, "1.1.1.1").nextCalled).toBe(false);

    clock.advance(60_001);
    expect(run(limiter, "1.1.1.1").nextCalled).toBe(true);
  });
});
