import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AssistantError,
  callGemini,
  classifyGeminiError,
  withTimeout,
} from "../src/services/assistant.service.js";

function expectStatus(error: unknown, status: number, message: string): void {
  expect(error).toBeInstanceOf(AssistantError);
  const assistantError = error as AssistantError;
  expect(assistantError.status).toBe(status);
  expect(assistantError.message).toBe(message);
}

describe("classifyGeminiError", () => {
  it("maps unknown failures to a generic 502 without leaking details", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const original = new Error("boom: upstream said SECRET_DETAIL");
    const classified = classifyGeminiError(original);

    expectStatus(
      classified,
      502,
      "The assistant is temporarily unavailable. Please try again later."
    );
    expect(classified.message).not.toContain("boom");
    expect(classified.message).not.toContain("SECRET_DETAIL");
    // Full details stay server-side only.
    expect(consoleError).toHaveBeenCalledWith("Gemini request failed:", original);

    consoleError.mockRestore();
  });

  it("maps abort/timeout failures to 504", () => {
    const timeout = new Error("deadline exceeded");
    timeout.name = "TimeoutError";
    expectStatus(
      classifyGeminiError(timeout),
      504,
      "The assistant took too long to respond. Please try again."
    );

    const aborted = new Error("aborted");
    aborted.name = "AbortError";
    expectStatus(
      classifyGeminiError(aborted),
      504,
      "The assistant took too long to respond. Please try again."
    );
  });

  it("passes AssistantError through untouched", () => {
    const original = new AssistantError(400, "message is required.");
    expect(classifyGeminiError(original)).toBe(original);
  });

  it("classifies non-Error rejections as 502", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const classified = classifyGeminiError("just a string");
    expectStatus(
      classified,
      502,
      "The assistant is temporarily unavailable. Please try again later."
    );

    consoleError.mockRestore();
  });
});

describe("withTimeout", () => {
  it("rejects with a classifiable error when the work never settles", async () => {
    const never = new Promise<never>(() => undefined);

    await expect(withTimeout(never, 20)).rejects.toMatchObject({
      name: "AssistantTimeoutError",
    });

    // The sentinel classifies as a client-facing 504.
    const classified = classifyGeminiError(
      await withTimeout(never, 5).catch((error: unknown) => error)
    );
    expectStatus(
      classified,
      504,
      "The assistant took too long to respond. Please try again."
    );
  });

  it("resolves normally when the work finishes in time", async () => {
    await expect(
      withTimeout(Promise.resolve("fast enough"), 1_000)
    ).resolves.toBe("fast enough");
  });
});

describe("callGemini configuration guard", () => {
  const originalKey = process.env.GEMINI_API_KEY;

  afterEach(() => {
    if (originalKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = originalKey;
    }
  });

  it("answers 503 without any network call when the API key is missing", async () => {
    delete process.env.GEMINI_API_KEY;

    await expect(
      callGemini({ systemInstruction: "sys", prompt: "user" })
    ).rejects.toMatchObject({
      name: "AssistantError",
      status: 503,
      message: "The AI assistant is not configured on this server.",
    });
  });

  it("treats a blank API key as missing", async () => {
    process.env.GEMINI_API_KEY = "   ";

    await expect(
      callGemini({ systemInstruction: "sys", prompt: "user" })
    ).rejects.toMatchObject({ status: 503 });
  });
});
