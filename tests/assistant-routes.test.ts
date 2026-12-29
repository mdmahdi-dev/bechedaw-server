import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";
import { createAssistantRouter } from "../src/routes/assistant.routes.js";
import {
  AssistantError,
  askAssistant,
} from "../src/services/assistant.service.js";
import type {
  AssistantDependencies,
  FindApprovedListings,
  GenerateReply,
} from "../src/services/assistant.service.js";
import type { AssistantReply, GroundedListing } from "../src/types/assistant.js";

const listing: GroundedListing = {
  id: "656f00000000000000000002",
  title: "Road Bike",
  description: "Lightly used road bike.",
  category: "sports",
  price: 12000,
  condition: "good",
  location: "Manila",
};

function stubDeps(listings: GroundedListing[] = []): AssistantDependencies {
  const findApprovedListings: FindApprovedListings = async () => listings;
  const generateReply: GenerateReply = async () => "stubbed reply";
  return { findApprovedListings, generateReply };
}

function createApp(
  options?: Parameters<typeof createAssistantRouter>[0]
): Express {
  const app = express();
  // Mirrors src/index.ts: the assistant router mounts before the app-level
  // parser and owns its own body parsing.
  app.use("/api/assistant", createAssistantRouter(options));
  app.use(express.json());
  return app;
}

const envKeys = ["AI_RATE_LIMIT_MAX", "AI_RATE_LIMIT_WINDOW_MS"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of envKeys) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  vi.restoreAllMocks();
});

describe("POST /api/assistant — success", () => {
  it("answers 200 with the standard envelope, reply and grounded listings", async () => {
    const app = createApp({
      ask: async (): Promise<AssistantReply> => ({
        reply: "The road bike costs 12000.",
        listings: [listing],
      }),
    });

    const response = await request(app)
      .post("/api/assistant")
      .send({ message: "how much is the road bike?" });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      reply: "The road bike costs 12000.",
      listings: [listing],
    });
    expect(Object.keys(response.body).sort()).toEqual([
      "listings",
      "reply",
      "success",
    ]);
  });

  it("never serialises internal fields alongside the reply", async () => {
    const app = createApp({
      ask: async (): Promise<AssistantReply> => ({
        reply: "ok",
        listings: [listing],
      }),
    });

    const response = await request(app)
      .post("/api/assistant")
      .send({ message: "bike?" });

    const text = JSON.stringify(response.body);
    expect(text).not.toContain("sellerId");
    expect(text).not.toContain("apiKey");
    expect(text).not.toContain("GEMINI");
    expect(text).not.toContain("reviewNote");
  });
});

describe("POST /api/assistant — validation", () => {
  it("answers 400 for a missing message without calling Gemini", async () => {
    const generateReply = vi.fn<GenerateReply>(async () => "should not run");
    const findApprovedListings = vi.fn<FindApprovedListings>(async () => []);
    const app = createApp({
      ask: (body) =>
        askAssistant(body, { findApprovedListings, generateReply }),
    });

    const response = await request(app).post("/api/assistant").send({});

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      success: false,
      message: "message is required.",
    });
    expect(generateReply).not.toHaveBeenCalled();
    expect(findApprovedListings).not.toHaveBeenCalled();
  });

  it("answers 400 for an empty message", async () => {
    const app = createApp({ ask: (body) => askAssistant(body, stubDeps()) });

    const response = await request(app)
      .post("/api/assistant")
      .send({ message: "   " });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      success: false,
      message: "message must not be empty.",
    });
  });

  it("answers 400 for an oversized message", async () => {
    const app = createApp({ ask: (body) => askAssistant(body, stubDeps()) });

    const response = await request(app)
      .post("/api/assistant")
      .send({ message: "a".repeat(1001) });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      success: false,
      message: "message must be at most 1000 characters.",
    });
  });

  it("answers 400 for a non-object body", async () => {
    const app = createApp({ ask: (body) => askAssistant(body, stubDeps()) });

    // body-parser's strict mode already rejects JSON primitives, so an array
    // is the way to reach the service's object check.
    const response = await request(app)
      .post("/api/assistant")
      .send([{ message: "hi" }]);

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      success: false,
      message: "Request body must be a JSON object.",
    });
  });

  it("answers 400 for malformed JSON", async () => {
    const app = createApp({ ask: async () => ({ reply: "x", listings: [] }) });

    const response = await request(app)
      .post("/api/assistant")
      .set("Content-Type", "application/json")
      .send('{"message":');

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      success: false,
      message: "Request body must be valid JSON.",
    });
  });

  it("answers 413 for an oversized JSON body", async () => {
    const app = createApp({ ask: async () => ({ reply: "x", listings: [] }) });

    const response = await request(app)
      .post("/api/assistant")
      .send({ message: "a".repeat(150_000) });

    expect(response.status).toBe(413);
    expect(response.body).toEqual({
      success: false,
      message: "Request body is too large.",
    });
  });
});

describe("POST /api/assistant — upstream error handling", () => {
  it("maps Gemini failures to a generic 502", async () => {
    const app = createApp({
      ask: async () => {
        throw new AssistantError(
          502,
          "The assistant is temporarily unavailable. Please try again later."
        );
      },
    });

    const response = await request(app)
      .post("/api/assistant")
      .send({ message: "hello" });

    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      success: false,
      message: "The assistant is temporarily unavailable. Please try again later.",
    });
  });

  it("maps timeouts to a generic 504", async () => {
    const app = createApp({
      ask: async () => {
        throw new AssistantError(
          504,
          "The assistant took too long to respond. Please try again."
        );
      },
    });

    const response = await request(app)
      .post("/api/assistant")
      .send({ message: "hello" });

    expect(response.status).toBe(504);
    expect(response.body).toEqual({
      success: false,
      message: "The assistant took too long to respond. Please try again.",
    });
  });

  it("maps missing configuration to 503", async () => {
    const app = createApp({
      ask: async () => {
        throw new AssistantError(
          503,
          "The AI assistant is not configured on this server."
        );
      },
    });

    const response = await request(app)
      .post("/api/assistant")
      .send({ message: "hello" });

    expect(response.status).toBe(503);
    expect(response.body.success).toBe(false);
  });

  it("hides unexpected error internals behind a generic 500", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const app = createApp({
      ask: async () => {
        throw new Error("internal detail: API_KEY=super-secret-value");
      },
    });

    const response = await request(app)
      .post("/api/assistant")
      .send({ message: "hello" });

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      success: false,
      message: "Internal server error.",
    });
    expect(JSON.stringify(response.body)).not.toContain("super-secret-value");
    expect(consoleError).toHaveBeenCalled();
  });
});

describe("POST /api/assistant — rate limiting", () => {
  it("answers 429 with Retry-After after the configured maximum", async () => {
    const app = createApp({
      ask: async (): Promise<AssistantReply> => ({ reply: "ok", listings: [] }),
      rateLimit: { max: 2, windowMs: 60_000 },
    });

    const first = await request(app).post("/api/assistant").send({ message: "a" });
    const second = await request(app).post("/api/assistant").send({ message: "b" });
    const third = await request(app).post("/api/assistant").send({ message: "c" });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(429);
    expect(third.headers["retry-after"]).toBe("60");
    expect(third.body).toEqual({
      success: false,
      message: "Too many requests. Please try again later.",
    });
  });

  it("reads the budget from AI_RATE_LIMIT_MAX", async () => {
    process.env.AI_RATE_LIMIT_MAX = "1";
    process.env.AI_RATE_LIMIT_WINDOW_MS = "60000";
    const app = createApp({
      ask: async (): Promise<AssistantReply> => ({ reply: "ok", listings: [] }),
    });

    const first = await request(app).post("/api/assistant").send({ message: "a" });
    const second = await request(app).post("/api/assistant").send({ message: "b" });

    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
  });

  it("applies the limit before validation, so invalid requests also count", async () => {
    const app = createApp({
      ask: (body) => askAssistant(body, stubDeps()),
      rateLimit: { max: 1, windowMs: 60_000 },
    });

    const invalid = await request(app).post("/api/assistant").send({});
    const valid = await request(app).post("/api/assistant").send({ message: "hi" });

    expect(invalid.status).toBe(400);
    expect(valid.status).toBe(429);
  });

  it("falls back to defaults for an invalid AI_RATE_LIMIT_MAX", async () => {
    process.env.AI_RATE_LIMIT_MAX = "not-a-number";
    const app = createApp({
      ask: async (): Promise<AssistantReply> => ({ reply: "ok", listings: [] }),
    });

    // The default budget (20) is not exhausted by a couple of requests.
    const first = await request(app).post("/api/assistant").send({ message: "a" });
    const second = await request(app).post("/api/assistant").send({ message: "b" });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
  });
});
