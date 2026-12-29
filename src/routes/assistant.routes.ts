import express, { Router } from "express";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { readPositiveIntEnv } from "../config/env.js";
import { createRateLimiter } from "../middlewares/rate-limit.js";
import { AssistantError, askAssistant } from "../services/assistant.service.js";
import type { AssistantReply } from "../types/assistant.js";

/** Injectable collaborators so tests can mount the router without Gemini. */
export type AssistantRouterOptions = {
  /** Defaults to the real `askAssistant` (MongoDB grounding + Gemini). */
  ask?: (rawBody: unknown) => Promise<AssistantReply>;
  rateLimit?: {
    max?: number;
    windowMs?: number;
    now?: () => number;
  };
};

/** Runs an async handler and forwards any rejection to the error handler. */
function asyncRoute(
  handler: (req: Request, res: Response) => Promise<void>
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    void handler(req, res).catch(next);
  };
}

/**
 * Recognises client errors thrown by `express.json()` (malformed JSON → 400,
 * oversized body → 413) so they keep their real status instead of becoming a
 * misleading 500. `AssistantError` is always handled before this.
 */
function extractClientErrorStatus(error: unknown): number | null {
  if (error instanceof Error && "status" in error) {
    const status: unknown = error.status;
    if (typeof status === "number" && status >= 400 && status < 500) {
      return status;
    }
  }
  return null;
}

/**
 * Builds the public AI assistant routes.
 *
 * `POST /api/assistant` answers marketplace questions using only approved
 * listings from MongoDB, grounded into the Gemini prompt. No authentication
 * is required by design, so every request passes through an in-memory rate
 * limiter first. The Gemini API key stays on the server: it is read from
 * `GEMINI_API_KEY` inside the service and never serialized anywhere.
 *
 * @param options Injectable ask function and rate-limit overrides (tests).
 * @returns An Express router mounted under `/api/assistant`.
 */
export function createAssistantRouter(
  options: AssistantRouterOptions = {}
): Router {
  const router = Router();

  const ask = options.ask ?? ((body: unknown) => askAssistant(body));
  const limiter = createRateLimiter({
    max: options.rateLimit?.max ?? readPositiveIntEnv("AI_RATE_LIMIT_MAX", 20),
    windowMs:
      options.rateLimit?.windowMs ??
      readPositiveIntEnv("AI_RATE_LIMIT_WINDOW_MS", 60_000),
    now: options.rateLimit?.now,
  });

  // Public, rate-limited chat endpoint: no session cookie required.
  //
  // Order matters: the limiter rejects abusive clients before any body is
  // read, and this router's own `express.json()` (it is mounted before the
  // app-level parser, see `src/index.ts`) makes malformed or oversized JSON
  // fail *inside* this router — where the error handler below answers with
  // the API's JSON contract instead of Express' default HTML error page.
  router.post(
    "/",
    limiter,
    express.json(),
    asyncRoute(async (req, res) => {
      const result = await ask(req.body);
      res.status(200).json({
        success: true,
        reply: result.reply,
        listings: result.listings,
      });
    })
  );

  /* ---------------- Errors ---------------- */

  // Router-scoped JSON error handler: same contract as the listing router —
  // known errors keep their status and message, everything else becomes a
  // generic 500 with no internals or secrets exposed.
  router.use(
    (
      error: unknown,
      _req: Request,
      res: Response,
      next: NextFunction
    ): void => {
      if (res.headersSent) {
        next(error);
        return;
      }

      if (error instanceof AssistantError) {
        res.status(error.status).json({
          success: false,
          message: error.message,
        });
        return;
      }

      const clientStatus = extractClientErrorStatus(error);
      if (clientStatus !== null) {
        res.status(clientStatus).json({
          success: false,
          message:
            clientStatus === 413
              ? "Request body is too large."
              : "Request body must be valid JSON.",
        });
        return;
      }

      console.error("Unexpected assistant error:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error.",
      });
    }
  );

  return router;
}
