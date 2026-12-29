import { ApiError, GoogleGenAI } from "@google/genai";
import type { Collection, Filter } from "mongodb";
import { getDB } from "../config/database.js";
import { readPositiveIntEnv } from "../config/env.js";
import {
  MAX_ASSISTANT_MESSAGE_LENGTH,
  type AssistantReply,
  type AssistantRequest,
  type GroundedListing,
} from "../types/assistant.js";
import type { ListingDocument } from "../types/listing.js";

const LISTING_COLLECTION = "listing";

/** Most approved listings ever injected into the model context. */
const MAX_GROUNDING_LISTINGS = 10;
/** Descriptions are truncated so one listing cannot blow the context budget. */
const MAX_CONTEXT_DESCRIPTION_LENGTH = 300;
/** Search terms extracted from the user message (mirrors the browse cap). */
const MAX_SEARCH_TERMS = 8;
const MAX_TERM_LENGTH = 40;
/** Minimum useful term length after stop-word removal. */
const MIN_TERM_LENGTH = 2;

/** Current default Gemini model; overridable per deployment via env. */
const DEFAULT_MODEL = "gemini-3.8-flash";
const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 60_000;
/** Caps reply length so a runaway generation cannot flood the client. */
const MAX_OUTPUT_TOKENS = 1024;
const TEMPERATURE = 0.2;

/**
 * Function words, greetings and brand noise that carry no search value.
 * Content words (including "buy"/"sell"/"cheap") are deliberately kept —
 * they are what listings actually match on.
 */
const STOP_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "else", "of", "to",
  "in", "on", "at", "for", "with", "about", "as", "by", "from", "into",
  "is", "are", "was", "were", "be", "been", "being", "am",
  "do", "does", "did", "doing", "have", "has", "had", "having",
  "i", "you", "he", "she", "it", "we", "they", "me", "him", "her", "us",
  "them", "my", "your", "his", "its", "our", "their", "mine", "yours",
  "this", "that", "these", "those", "there", "here",
  "what", "which", "who", "whom", "whose", "when", "where", "why", "how",
  "can", "could", "will", "would", "shall", "should", "may", "might",
  "must", "not", "no", "yes", "any", "some", "all", "both", "each",
  "every", "few", "more", "most", "other", "another", "than", "too",
  "very", "just", "only", "also", "up", "down", "out", "off", "over",
  "under", "again", "further", "once", "now", "get", "got", "want",
  "would", "like", "please", "hi", "hello", "hey", "thanks", "thank",
  "sorry", "bechedaw", "marketplace", "app", "website",
]);

/**
 * Error that already knows the HTTP status the route should answer with.
 * Mirrors `ListingError`: anything else that escapes the service is treated
 * as unexpected and becomes a generic 500 by the router's error handler.
 */
export class AssistantError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "AssistantError";
    this.status = status;
  }
}

/** Sentinel thrown by {@link withTimeout} so timeouts are classifiable. */
class AssistantTimeoutError extends Error {
  constructor() {
    super("Assistant request timed out.");
    this.name = "AssistantTimeoutError";
  }
}

/* ------------------------------------------------------------------ *
 * Dependency seams (so tests never touch the network or the database)
 * ------------------------------------------------------------------ */

/** Retrieves approved listings relevant to the extracted search terms. */
export type FindApprovedListings = (
  terms: string[]
) => Promise<GroundedListing[]>;

/** Produces the assistant reply from a grounded prompt. */
export type GenerateReply = (args: {
  systemInstruction: string;
  prompt: string;
}) => Promise<string>;

export type AssistantDependencies = {
  findApprovedListings: FindApprovedListings;
  generateReply: GenerateReply;
};

/* ------------------------------------------------------------------ *
 * Validation
 * ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates the assistant request body. Rejects non-object bodies, missing,
 * non-string, empty and oversized messages with a 400 — the same contract
 * the listing service uses for its payloads.
 */
export function parseAssistantBody(body: unknown): AssistantRequest {
  if (!isRecord(body)) {
    throw new AssistantError(400, "Request body must be a JSON object.");
  }
  const message = body.message;
  if (typeof message !== "string") {
    throw new AssistantError(400, "message is required.");
  }
  const trimmed = message.trim();
  if (trimmed.length === 0) {
    throw new AssistantError(400, "message must not be empty.");
  }
  if (trimmed.length > MAX_ASSISTANT_MESSAGE_LENGTH) {
    throw new AssistantError(
      400,
      `message must be at most ${MAX_ASSISTANT_MESSAGE_LENGTH} characters.`
    );
  }
  return { message: trimmed };
}

/* ------------------------------------------------------------------ *
 * Search-term extraction + grounding
 * ------------------------------------------------------------------ */

/**
 * Splits the message into search terms: lower-cased, stop-words removed,
 * de-duplicated, length-bounded and capped. Non-alphanumeric characters are
 * treated as separators, so input can never reach MongoDB unescaped.
 */
export function extractSearchTerms(message: string): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const raw of message.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    const term = raw.slice(0, MAX_TERM_LENGTH);
    if (term.length < MIN_TERM_LENGTH) {
      continue;
    }
    if (STOP_WORDS.has(term)) {
      continue;
    }
    if (seen.has(term)) {
      continue;
    }
    seen.add(term);
    terms.push(term);
    if (terms.length >= MAX_SEARCH_TERMS) {
      break;
    }
  }
  return terms;
}

/** Escapes regex metacharacters so user input is always matched literally. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Matching variants for one search term: the term itself plus a naive
 * singular — a trailing "s" stripped — so "iphones" also matches "iPhone".
 * Words already ending in `ss`/`us`/`is`/`as` and terms shorter than 4
 * characters are left untouched to avoid junk matches ("glass" must not
 * become "glas").
 */
function termVariants(term: string): string[] {
  const variants = [term];
  if (
    term.length >= 4 &&
    term.endsWith("s") &&
    !/(?:ss|us|is|as)$/.test(term)
  ) {
    variants.push(term.slice(0, -1));
  }
  return variants;
}

/**
 * Builds the MongoDB filter for the grounding query.
 *
 * `status` is **hard-coded to `approved`** here — exactly like the public
 * browse — so pending/rejected listings can never reach the model, and the
 * request cannot widen it either. `mode: "all"` requires every term to
 * match (precise); `mode: "any"` matches at least one term (recall
 * fallback used when the precise query finds nothing).
 *
 * Exported for tests: this is the single place the approved-only guarantee
 * lives.
 */
export function buildApprovedListingFilter(
  terms: string[],
  mode: "all" | "any"
): Filter<ListingDocument> {
  const clauses: Filter<ListingDocument>[] = terms.map((term) => {
    const pattern = new RegExp(termVariants(term).map(escapeRegExp).join("|"), "i");
    const clause: Filter<ListingDocument> = {
      $or: [{ title: pattern }, { description: pattern }],
    };
    return clause;
  });
  if (mode === "all") {
    return { status: "approved", $and: clauses };
  }
  return { status: "approved", $or: clauses };
}

/** Explicit field-by-field projection — nothing internal can leak. */
function toGrounded(document: ListingDocument): GroundedListing {
  return {
    id: document._id.toHexString(),
    title: document.title,
    description: document.description,
    category: document.category,
    price: document.price,
    condition: document.condition,
    location: document.location,
  };
}

function getCollection(): Collection<ListingDocument> {
  // Resolved lazily so importing this module never touches the DB before
  // `connectDB()` has run (mirrors `config/auth.ts`'s dynamic import).
  return getDB().collection<ListingDocument>(LISTING_COLLECTION);
}

/**
 * Approved-only grounding query: precise AND match first, recall-oriented OR
 * fallback second, newest first, hard-capped. Returns `[]` when the message
 * yields no usable terms — the caller then marks the context accordingly.
 */
export async function findApprovedListings(
  terms: string[]
): Promise<GroundedListing[]> {
  if (terms.length === 0) {
    return [];
  }

  const collection = getCollection();
  const sort = { createdAt: -1 } as const;

  let documents = await collection
    .find(buildApprovedListingFilter(terms, "all"))
    .sort(sort)
    .limit(MAX_GROUNDING_LISTINGS)
    .toArray();

  if (documents.length === 0) {
    documents = await collection
      .find(buildApprovedListingFilter(terms, "any"))
      .sort(sort)
      .limit(MAX_GROUNDING_LISTINGS)
      .toArray();
  }

  return documents.map(toGrounded);
}

/**
 * Renders the grounding context for the prompt. An empty result becomes an
 * explicit `NO_MATCHING_LISTINGS` marker so the model — and through it the
 * user — is told plainly that the database has nothing matching.
 */
export function buildGroundingContext(listings: GroundedListing[]): string {
  if (listings.length === 0) {
    return "APPROVED_LISTINGS_CONTEXT:\nNO_MATCHING_LISTINGS";
  }

  const entries = listings.map((listing) => ({
    id: listing.id,
    title: listing.title,
    price: listing.price,
    category: listing.category,
    condition: listing.condition,
    location: listing.location,
    description:
      listing.description.length > MAX_CONTEXT_DESCRIPTION_LENGTH
        ? `${listing.description.slice(0, MAX_CONTEXT_DESCRIPTION_LENGTH)}…`
        : listing.description,
  }));

  return [
    `APPROVED_LISTINGS_CONTEXT (only these approved listings exist; results are capped at ${MAX_GROUNDING_LISTINGS}):`,
    JSON.stringify(entries),
  ].join("\n");
}

/* ------------------------------------------------------------------ *
 * Prompt
 * ------------------------------------------------------------------ */

/**
 * System instruction: grounds every marketplace answer in the provided
 * approved listings and forbids fabricating products, prices, availability
 * or seller details.
 */
export const SYSTEM_INSTRUCTION = [
  "You are the official assistant for Bechedaw, a community buy & sell marketplace.",
  "",
  "Rules:",
  "- Answer only questions about the Bechedaw marketplace. For unrelated questions, briefly say you can only help with Bechedaw marketplace questions.",
  "- Ground every marketplace answer strictly in the APPROVED_LISTINGS_CONTEXT given with each message. Only approved listings are ever provided.",
  "- Never invent products, prices, availability, seller information, or locations. Quote prices exactly as provided.",
  "- If the context is NO_MATCHING_LISTINGS, or no listed item matches the question, clearly tell the user the marketplace currently has no matching approved listings and suggest rephrasing or browsing the catalog.",
  "- Do not mention sellers or account details; they are not part of the context.",
  "- Keep answers concise, factual, and friendly.",
  "- You cannot place orders, negotiate, or access user accounts.",
].join("\n");

/** Assembles the per-request prompt: grounding context + user message. */
export function buildPrompt(
  message: string,
  listings: GroundedListing[]
): string {
  return [
    buildGroundingContext(listings),
    "USER_MESSAGE:",
    message,
  ].join("\n\n");
}

/* ------------------------------------------------------------------ *
 * Gemini integration (backend-only; the key never leaves this process)
 * ------------------------------------------------------------------ */

/** Reads and bounds the per-request timeout from the environment. */
function readTimeoutMs(): number {
  const configured = readPositiveIntEnv("GEMINI_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);
  return Math.min(Math.max(configured, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
}

/**
 * Races `work` against a timer. The timer is always cleared, so a slow
 * (rather than failed) Gemini call can never keep the process awake or leak
 * a handle into tests.
 *
 * Exported for tests: this is the server-side deadline that guarantees a
 * hung Gemini call still produces a classifiable timeout.
 */
export function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new AssistantTimeoutError()), timeoutMs);
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

/** True for errors that represent our own or the SDK's request deadline. */
function isTimeoutLike(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  if (error.name === "AssistantTimeoutError" || error.name === "TimeoutError" || error.name === "AbortError") {
    return true;
  }
  return (
    error instanceof ApiError &&
    (error.status === 408 || error.status === 504)
  );
}

/**
 * Translates any Gemini failure into a client-safe `AssistantError`:
 * timeouts become 504, everything else 502 — always with a generic message.
 * Full details are logged server-side only; the API key is never included.
 */
export function classifyGeminiError(error: unknown): AssistantError {
  if (error instanceof AssistantError) {
    return error;
  }
  if (isTimeoutLike(error)) {
    return new AssistantError(
      504,
      "The assistant took too long to respond. Please try again."
    );
  }
  console.error("Gemini request failed:", error);
  return new AssistantError(
    502,
    "The assistant is temporarily unavailable. Please try again later."
  );
}

/** Cached client, invalidated when the key changes (e.g. in tests). */
let cachedClient: { apiKey: string; client: GoogleGenAI } | null = null;

function getGenAiClient(apiKey: string): GoogleGenAI {
  if (cachedClient !== null && cachedClient.apiKey === apiKey) {
    return cachedClient.client;
  }
  const client = new GoogleGenAI({ apiKey });
  cachedClient = { apiKey, client };
  return client;
}

/**
 * Calls Gemini with the grounded prompt.
 *
 * - The API key is read exclusively from `GEMINI_API_KEY` on the server and
 *   never appears in any response.
 * - Missing key → 503 at request time (startup is not aborted, so the rest
 *   of the API keeps working without the assistant).
 * - Deadline enforced twice: the SDK's per-request HTTP timeout and an
 *   independent `Promise.race` guard, so a hung call still returns 504.
 */
export async function callGemini(args: {
  systemInstruction: string;
  prompt: string;
}): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (apiKey === undefined || apiKey.trim() === "") {
    throw new AssistantError(
      503,
      "The AI assistant is not configured on this server."
    );
  }

  const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
  const timeoutMs = readTimeoutMs();
  const ai = getGenAiClient(apiKey.trim());

  let text: string | undefined;
  try {
    const response = await withTimeout(
      ai.models.generateContent({
        model,
        contents: args.prompt,
        config: {
          systemInstruction: args.systemInstruction,
          temperature: TEMPERATURE,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          httpOptions: { timeout: timeoutMs },
          abortSignal: AbortSignal.timeout(timeoutMs),
        },
      }),
      timeoutMs
    );
    text = response.text;
  } catch (error) {
    throw classifyGeminiError(error);
  }

  const trimmed = text?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    console.error("Gemini returned an empty response.");
    throw new AssistantError(
      502,
      "The assistant is temporarily unavailable. Please try again later."
    );
  }
  return trimmed;
}

/* ------------------------------------------------------------------ *
 * Entry point
 * ------------------------------------------------------------------ */

function defaultDependencies(): AssistantDependencies {
  return { findApprovedListings, generateReply: callGemini };
}

/**
 * Answers one marketplace question, grounded in approved listings.
 *
 * Flow: validate → extract terms → fetch approved listings from MongoDB →
 * build grounded prompt → call Gemini → return reply plus the listings that
 * were actually used, so the client can render them (empty array + the
 * `NO_MATCHING_LISTINGS` marker inside the prompt when nothing matched).
 *
 * @param rawBody Untrusted request body.
 * @param deps Injectable collaborators; defaults to MongoDB + Gemini.
 * @throws {AssistantError} 400 on invalid input, 502/503/504 on upstream
 *   failures — always with a client-safe message.
 */
export async function askAssistant(
  rawBody: unknown,
  deps: AssistantDependencies = defaultDependencies()
): Promise<AssistantReply> {
  const { message } = parseAssistantBody(rawBody);

  const terms = extractSearchTerms(message);
  const listings = await deps.findApprovedListings(terms);
  const prompt = buildPrompt(message, listings);

  const reply = await deps.generateReply({
    systemInstruction: SYSTEM_INSTRUCTION,
    prompt,
  });

  return { reply, listings };
}
