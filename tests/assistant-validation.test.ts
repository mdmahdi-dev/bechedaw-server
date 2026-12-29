import { describe, expect, it, vi } from "vitest";
import {
  AssistantError,
  askAssistant,
  parseAssistantBody,
} from "../src/services/assistant.service.js";
import type {
  AssistantDependencies,
  FindApprovedListings,
  GenerateReply,
} from "../src/services/assistant.service.js";
import { MAX_ASSISTANT_MESSAGE_LENGTH } from "../src/types/assistant.js";

function createDeps(): {
  deps: AssistantDependencies;
  find: ReturnType<typeof vi.fn<FindApprovedListings>>;
  generate: ReturnType<typeof vi.fn<GenerateReply>>;
} {
  const find = vi.fn<FindApprovedListings>(async () => []);
  const generate = vi.fn<GenerateReply>(async () => "stubbed reply");
  return {
    deps: { findApprovedListings: find, generateReply: generate },
    find,
    generate,
  };
}

async function expectStatus(
  promise: Promise<unknown>,
  status: number
): Promise<void> {
  await expect(promise).rejects.toMatchObject({
    name: "AssistantError",
    status,
  });
}

describe("parseAssistantBody", () => {
  it("rejects a non-object body", () => {
    expect(() => parseAssistantBody(null)).toThrowError(AssistantError);
    expect(() => parseAssistantBody("hello")).toThrowError(AssistantError);
    expect(() => parseAssistantBody([{ message: "hi" }])).toThrowError(
      AssistantError
    );
  });

  it("rejects a missing or non-string message", () => {
    expect(() => parseAssistantBody({})).toThrowError(AssistantError);
    expect(() => parseAssistantBody({ message: 42 })).toThrowError(
      AssistantError
    );
    expect(() => parseAssistantBody({ message: { text: "hi" } })).toThrowError(
      AssistantError
    );
  });

  it("rejects an empty or whitespace-only message", () => {
    expect(() => parseAssistantBody({ message: "" })).toThrowError(
      AssistantError
    );
    expect(() => parseAssistantBody({ message: "   \n\t " })).toThrowError(
      AssistantError
    );
  });

  it("rejects an oversized message", () => {
    const message = "a".repeat(MAX_ASSISTANT_MESSAGE_LENGTH + 1);
    expect(() => parseAssistantBody({ message })).toThrowError(AssistantError);
  });

  it("accepts a bounded message and trims it", () => {
    const message = "a".repeat(MAX_ASSISTANT_MESSAGE_LENGTH);
    expect(parseAssistantBody({ message: `  ${message}  ` })).toEqual({
      message,
    });
    expect(parseAssistantBody({ message: "  laptops under 5000  " })).toEqual({
      message: "laptops under 5000",
    });
  });

  it("reports validation problems as 400 with safe messages", () => {
    try {
      parseAssistantBody({ message: "" });
      throw new Error("expected parseAssistantBody to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(AssistantError);
      expect((error as AssistantError).status).toBe(400);
      expect((error as AssistantError).message).toBe(
        "message must not be empty."
      );
    }
  });
});

describe("askAssistant validation", () => {
  it("fails validation before touching grounding or Gemini", async () => {
    const { deps, find, generate } = createDeps();

    await expectStatus(askAssistant({}, deps), 400);
    await expectStatus(askAssistant({ message: "" }, deps), 400);
    await expectStatus(
      askAssistant({ message: "x".repeat(MAX_ASSISTANT_MESSAGE_LENGTH + 1) }, deps),
      400
    );
    await expectStatus(askAssistant(undefined, deps), 400);

    expect(find).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("resolves with a reply and the grounded listings", async () => {
    const { deps } = createDeps();
    const result = await askAssistant({ message: "  laptop?  " }, deps);

    expect(result).toEqual({ reply: "stubbed reply", listings: [] });
    expect(Object.keys(result).sort()).toEqual(["listings", "reply"]);
  });
});
