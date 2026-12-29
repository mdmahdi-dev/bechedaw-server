import { describe, expect, it, vi } from "vitest";
import {
  SYSTEM_INSTRUCTION,
  askAssistant,
  buildApprovedListingFilter,
  buildGroundingContext,
  buildPrompt,
  extractSearchTerms,
  findApprovedListings,
} from "../src/services/assistant.service.js";
import type {
  AssistantDependencies,
  FindApprovedListings,
  GenerateReply,
} from "../src/services/assistant.service.js";
import type { GroundedListing } from "../src/types/assistant.js";

const listing: GroundedListing = {
  id: "656f00000000000000000001",
  title: "Gaming Laptop RTX 4060",
  description: "Barely used gaming laptop with original charger.",
  category: "electronics",
  price: 45000,
  condition: "good",
  location: "Cebu City",
};

describe("extractSearchTerms", () => {
  it("keeps content words and drops stop words", () => {
    const terms = extractSearchTerms("Do you have any laptops under 5000?");
    expect(terms).toContain("laptops");
    expect(terms).toContain("5000");
    for (const stop of ["do", "you", "have", "any", "under"]) {
      expect(terms).not.toContain(stop);
    }
  });

  it("de-duplicates terms and caps the count", () => {
    expect(extractSearchTerms("laptop laptop laptop")).toEqual(["laptop"]);

    const many = Array.from(
      { length: 15 },
      (_, index) => `word${index}`
    ).join(" ");
    expect(extractSearchTerms(many)).toHaveLength(8);
  });

  it("returns no terms for greetings or noise only", () => {
    expect(extractSearchTerms("hi there")).toEqual([]);
    expect(extractSearchTerms("!!! ...")).toEqual([]);
  });
});

describe("buildApprovedListingFilter", () => {
  it("hard-codes status to approved in every mode", () => {
    expect(buildApprovedListingFilter(["laptop"], "all").status).toBe(
      "approved"
    );
    expect(buildApprovedListingFilter(["laptop"], "any").status).toBe(
      "approved"
    );
  });

  it("uses AND for 'all' and OR for 'any'", () => {
    const all = buildApprovedListingFilter(["a", "b"], "all");
    expect(all.$and).toHaveLength(2);
    expect(all.$or).toBeUndefined();

    const any = buildApprovedListingFilter(["a", "b"], "any");
    expect(any.$or).toHaveLength(2);
    expect(any.$and).toBeUndefined();
  });

  it("escapes regex metacharacters in user terms", () => {
    const filter = buildApprovedListingFilter(["c++"], "all");
    const clause = filter.$and?.[0];
    const titleCondition = clause?.$or?.[0]?.title;

    expect(titleCondition).toBeInstanceOf(RegExp);
    expect(String(titleCondition)).toBe("/c\\+\\+/i");
  });

  it("also matches a singular title when the user types the plural", () => {
    const filter = buildApprovedListingFilter(["iphones"], "all");
    const clause = filter.$and?.[0];
    const titleCondition = clause?.$or?.[0]?.title;

    expect(titleCondition).toBeInstanceOf(RegExp);
    expect(String(titleCondition)).toBe("/iphones|iphone/i");
    // The regex must actually match the real approved listing title.
    expect(
      titleCondition instanceof RegExp &&
        titleCondition.test("iPhone 13 Pro, 128GB — Unlocked")
    ).toBe(true);
  });

  it("does not strip the trailing s from ss/us/is/as words or short terms", () => {
    expect(String(buildApprovedListingFilter(["glass"], "all").$and?.[0]?.$or?.[0]?.title)).toBe(
      "/glass/i"
    );
    expect(String(buildApprovedListingFilter(["bus"], "all").$and?.[0]?.$or?.[0]?.title)).toBe(
      "/bus/i"
    );
    expect(String(buildApprovedListingFilter(["cars"], "all").$and?.[0]?.$or?.[0]?.title)).toBe(
      "/cars|car/i"
    );
  });
});

describe("findApprovedListings", () => {
  it("returns an empty result without touching the database when there are no terms", async () => {
    // The guard runs before `getCollection()`, so no connection is needed.
    await expect(findApprovedListings([])).resolves.toEqual([]);
  });
});

describe("grounding context", () => {
  it("emits an explicit marker when nothing matched", () => {
    expect(buildGroundingContext([])).toBe(
      "APPROVED_LISTINGS_CONTEXT:\nNO_MATCHING_LISTINGS"
    );
  });

  it("serialises only whitelisted listing fields", () => {
    const context = buildGroundingContext([listing]);

    expect(context).toContain("Gaming Laptop RTX 4060");
    expect(context).toContain('"price":45000');
    expect(context).toContain('"category":"electronics"');
    expect(context).not.toContain("sellerId");
    expect(context).not.toContain("status");
    expect(context).not.toContain("reviewNote");
  });

  it("truncates long descriptions", () => {
    const long: GroundedListing = {
      ...listing,
      description: "x".repeat(500),
    };
    const context = buildGroundingContext([long]);

    expect(context).toContain("x".repeat(300));
    expect(context).not.toContain("x".repeat(301));
  });

  it("builds a prompt containing both context and the user message", () => {
    const prompt = buildPrompt("how much is the laptop?", [listing]);

    expect(prompt).toContain("APPROVED_LISTINGS_CONTEXT");
    expect(prompt).toContain("Gaming Laptop RTX 4060");
    expect(prompt).toContain("USER_MESSAGE:");
    expect(prompt).toContain("how much is the laptop?");
  });
});

describe("askAssistant grounding", () => {
  function createCaptureDeps(listings: GroundedListing[]): {
    deps: AssistantDependencies;
    prompts: string[];
    systemInstructions: string[];
  } {
    const prompts: string[] = [];
    const systemInstructions: string[] = [];
    const findApprovedListings: FindApprovedListings = async () => listings;
    const generateReply: GenerateReply = async (args) => {
      prompts.push(args.prompt);
      systemInstructions.push(args.systemInstruction);
      return "grounded answer";
    };
    return {
      deps: { findApprovedListings, generateReply },
      prompts,
      systemInstructions,
    };
  }

  it("passes approved listings into the prompt and returns them", async () => {
    const { deps, prompts, systemInstructions } = createCaptureDeps([listing]);

    const result = await askAssistant({ message: "laptop price?" }, deps);

    expect(result.reply).toBe("grounded answer");
    expect(result.listings).toEqual([listing]);
    expect(prompts[0]).toContain("Gaming Laptop RTX 4060");
    expect(prompts[0]).not.toContain("NO_MATCHING_LISTINGS");
    expect(systemInstructions[0]).toBe(SYSTEM_INSTRUCTION);
  });

  it("marks the context and returns no listings when the database has none", async () => {
    const { deps, prompts } = createCaptureDeps([]);

    const result = await askAssistant({ message: "rare nonexisting item" }, deps);

    expect(result.listings).toEqual([]);
    expect(prompts[0]).toContain("NO_MATCHING_LISTINGS");
  });

  it("instructs the model never to fabricate listings", () => {
    expect(SYSTEM_INSTRUCTION).toContain(
      "Never invent products, prices, availability, seller information, or locations"
    );
    expect(SYSTEM_INSTRUCTION).toContain("NO_MATCHING_LISTINGS");
    expect(SYSTEM_INSTRUCTION).toContain("approved listings");
  });

  it("extracts search terms from the message for the grounding query", async () => {
    const find = vi.fn<FindApprovedListings>(async () => []);
    const generateReply: GenerateReply = async () => "ok";

    await askAssistant(
      { message: "Do you have any laptops for sale?" },
      { findApprovedListings: find, generateReply }
    );

    expect(find).toHaveBeenCalledTimes(1);
    const terms = find.mock.calls[0][0];
    expect(terms).toContain("laptops");
    expect(terms).toContain("sale");
    expect(terms).not.toContain("you");
  });
});
