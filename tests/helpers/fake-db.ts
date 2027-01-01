import { ObjectId } from "mongodb";

/**
 * A stored document. Everything the order service reads or writes is a
 * plain JSON value, so `unknown` keeps the fake honest without `any`.
 */
export type FakeDocument = Record<string, unknown>;

/**
 * The subset of MongoDB's `IndexDescription` this fake understands.
 *
 * Anything it does not understand throws instead of being silently ignored —
 * a test must never pass because the fake quietly skipped an index.
 */
export type FakeIndexSpec = {
  name?: string;
  key: Record<string, unknown>;
  unique?: boolean;
  partialFilterExpression?: Record<string, unknown>;
};

export type FakeCursor = {
  sort(spec: Record<string, unknown>): FakeCursor;
  skip(count: number): FakeCursor;
  limit(count: number): FakeCursor;
  toArray(): Promise<FakeDocument[]>;
};

export type FakeUpdateResult = {
  readonly matchedCount: number;
  readonly modifiedCount: number;
};

export type FakeCollection = {
  /** Seeded directly by tests; the service never touches this property. */
  readonly docs: FakeDocument[];
  findOne(
    filter: FakeDocument,
    options?: { readonly projection?: Record<string, unknown> }
  ): Promise<FakeDocument | null>;
  find(
    filter: FakeDocument,
    options?: { readonly projection?: Record<string, unknown> }
  ): FakeCursor;
  insertOne(document: FakeDocument): Promise<{ insertedId: ObjectId }>;
  updateOne(filter: FakeDocument, update: FakeDocument): Promise<FakeUpdateResult>;
  countDocuments(filter: FakeDocument): Promise<number>;
  aggregate(pipeline: readonly FakeDocument[]): {
    toArray(): Promise<FakeDocument[]>;
  };
  createIndexes(specs: readonly FakeIndexSpec[]): Promise<string[]>;
  /** Mirrors the driver: `listIndexes()` hands back a cursor, not a promise. */
  listIndexes(): { toArray(): Promise<Array<FakeIndexSpec & { name: string }>> };
};

export type FakeDb = {
  collection(name: string): FakeCollection;
};

/* ------------------------------------------------------------------ *
 * Filter matching
 * ------------------------------------------------------------------ */

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** `{ $exists: … }` clauses — the only operator the partial index uses. */
function isOperatorClause(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof ObjectId) &&
    !(value instanceof Date) &&
    !(value instanceof RegExp)
  );
}

function matchesFilter(document: FakeDocument, filter: FakeDocument): boolean {
  return Object.entries(filter).every(([field, expected]) => {
    const actual = document[field];

    if (isOperatorClause(expected)) {
      const clause = expected as Record<string, unknown>;
      if ("$exists" in clause) {
        return isPresent(actual) === Boolean(clause.$exists);
      }
      if ("$in" in clause && Array.isArray(clause.$in)) {
        return clause.$in.some((candidate) => String(candidate) === String(actual));
      }
      if ("$eq" in clause) {
        return String(actual) === String(clause.$eq);
      }
      throw new Error(`fake-db: unsupported filter operator on "${field}".`);
    }

    // `ObjectId` compares by hex; everything else by stringified value.
    return String(actual) === String(expected);
  });
}

function projectDocument(
  document: FakeDocument,
  projection?: Record<string, unknown>
): FakeDocument {
  if (!projection) return { ...document };
  const projected: FakeDocument = {};
  for (const [field, include] of Object.entries(projection)) {
    if (include === 1 && field in document) projected[field] = document[field];
  }
  if (projection._id !== 0 && "_id" in document) projected._id = document._id;
  return projected;
}

function compareValues(left: unknown, right: unknown): number {
  const a =
    left instanceof Date
      ? left.getTime()
      : typeof left === "number"
        ? left
        : String(left ?? "");
  const b =
    right instanceof Date
      ? right.getTime()
      : typeof right === "number"
        ? right
        : String(right ?? "");

  if (typeof a === "number" && typeof b === "number") {
    return a === b ? 0 : a < b ? -1 : 1;
  }

  const asText = String(a);
  const otherText = String(b);
  return asText === otherText ? 0 : asText < otherText ? -1 : 1;
}

/* ------------------------------------------------------------------ *
 * Collection
 * ------------------------------------------------------------------ */

function duplicateKeyError(indexName: string): Error {
  // Shaped like the real driver's error so `isDuplicateKeyError` matches it.
  return Object.assign(
    new Error(
      `E11000 duplicate key error collection: fake index ${indexName}`
    ),
    { code: 11000 }
  );
}

/**
 * Single-field unique index support: throws `code: 11000` when `document`
 * would collide with an already-stored document, mirroring how MongoDB
 * enforces the guarantee *inside* the insert rather than before it.
 */
function assertInsertAllowed(
  indexes: FakeIndexSpec[],
  stored: FakeDocument[],
  document: FakeDocument
): void {
  for (const index of indexes) {
    if (index.unique !== true) continue;

    const fields = Object.keys(index.key);
    if (fields.length !== 1) {
      throw new Error("fake-db: only single-field unique indexes are supported.");
    }

    const field = fields[0];
    const partial = index.partialFilterExpression;

    let partialOnExists = false;
    if (partial !== undefined) {
      const clause = partial[field];
      partialOnExists =
        Object.keys(partial).length === 1 &&
        isOperatorClause(clause) &&
        (clause as { $exists?: unknown }).$exists === true;
      if (!partialOnExists) {
        throw new Error(
          "fake-db: the only supported partial filter is { field: { $exists: true } }."
        );
      }
    }

    const value = document[field];
    if (partialOnExists && !isPresent(value)) continue;

    const clash = stored.some((existing) => {
      const existingValue = existing[field];
      if (partialOnExists && !isPresent(existingValue)) return false;
      return String(existingValue) === String(value);
    });

    if (clash) {
      throw duplicateKeyError(index.name ?? field);
    }
  }
}

function createCollection(): FakeCollection {
  const docs: FakeDocument[] = [];
  const indexes: FakeIndexSpec[] = [];

  const collection: FakeCollection = {
    docs,

    async findOne(
      filter: FakeDocument,
      options?: { readonly projection?: Record<string, unknown> }
    ): Promise<FakeDocument | null> {
      const found = docs.find((document) => matchesFilter(document, filter));
      return found ? projectDocument(found, options?.projection) : null;
    },

    find(
      filter: FakeDocument,
      options?: { readonly projection?: Record<string, unknown> }
    ): FakeCursor {
      const matched = docs.filter((document) => matchesFilter(document, filter));
      let sortSpec: Record<string, unknown> = {};
      let skipCount = 0;
      let limitCount = Number.POSITIVE_INFINITY;

      const cursor: FakeCursor = {
        sort(spec: Record<string, unknown>): FakeCursor {
          sortSpec = spec;
          return cursor;
        },
        skip(count: number): FakeCursor {
          skipCount = count;
          return cursor;
        },
        limit(count: number): FakeCursor {
          limitCount = count;
          return cursor;
        },
        async toArray(): Promise<FakeDocument[]> {
          const ordered = [...matched];
          const entries = Object.entries(sortSpec);
          if (entries.length > 0) {
            ordered.sort((left, right) => {
              for (const [field, direction] of entries) {
                const result = compareValues(left[field], right[field]);
                if (result !== 0) {
                  return typeof direction === "number" && direction < 0
                    ? -result
                    : result;
                }
              }
              return 0;
            });
          }
          const end = Number.isFinite(limitCount)
            ? skipCount + limitCount
            : ordered.length;
          return ordered
            .slice(skipCount, end)
            .map((document) => projectDocument(document, options?.projection));
        },
      };

      return cursor;
    },

    async insertOne(document: FakeDocument): Promise<{ insertedId: ObjectId }> {
      assertInsertAllowed(indexes, docs, document);
      docs.push({ ...document });
      const id = document._id;
      return { insertedId: id instanceof ObjectId ? id : new ObjectId() };
    },

    async updateOne(
      filter: FakeDocument,
      update: FakeDocument
    ): Promise<FakeUpdateResult> {
      const document = docs.find((candidate) => matchesFilter(candidate, filter));
      if (!document) return { matchedCount: 0, modifiedCount: 0 };

      let modified = false;
      const setValues = update.$set;
      if (typeof setValues === "object" && setValues !== null) {
        for (const [field, value] of Object.entries(setValues)) {
          if (String(document[field]) !== String(value)) modified = true;
          document[field] = value;
        }
      }

      const unsetValues = update.$unset;
      if (typeof unsetValues === "object" && unsetValues !== null) {
        for (const field of Object.keys(unsetValues)) {
          if (field in document) {
            delete document[field];
            modified = true;
          }
        }
      }

      if (Object.keys(update).some((key) => key !== "$set" && key !== "$unset")) {
        throw new Error("fake-db: unsupported update operator.");
      }
      return { matchedCount: 1, modifiedCount: modified ? 1 : 0 };
    },

    async countDocuments(filter: FakeDocument): Promise<number> {
      return docs.filter((document) => matchesFilter(document, filter)).length;
    },

    aggregate(pipeline: readonly FakeDocument[]) {
      let results = docs;

      for (const stage of pipeline) {
        if ("$match" in stage) {
          const match = stage.$match;
          if (typeof match !== "object" || match === null || Array.isArray(match)) {
            throw new Error("fake-db: $match must be an object.");
          }
          results = results.filter((document) =>
            matchesFilter(document, match as FakeDocument)
          );
          continue;
        }

        if ("$group" in stage) {
          const group = stage.$group;
          if (typeof group !== "object" || group === null || Array.isArray(group)) {
            throw new Error("fake-db: $group must be an object.");
          }

          const groupSpec = group as FakeDocument;
          const idExpression = groupSpec._id;
          const groups = new Map<string, FakeDocument>();

          for (const document of results) {
            const groupId =
              typeof idExpression === "string" && idExpression.startsWith("$")
                ? document[idExpression.slice(1)]
                : idExpression;
            const key = String(groupId);
            let result = groups.get(key);
            if (!result) {
              result = { _id: groupId };
              for (const field of Object.keys(groupSpec)) {
                if (field !== "_id") result[field] = 0;
              }
              groups.set(key, result);
            }

            for (const [field, accumulator] of Object.entries(groupSpec)) {
              if (
                field === "_id" ||
                typeof accumulator !== "object" ||
                accumulator === null ||
                Array.isArray(accumulator) ||
                !("$sum" in accumulator)
              ) {
                if (field !== "_id") {
                  throw new Error("fake-db: only $sum group accumulators are supported.");
                }
                continue;
              }
              const sumExpression = accumulator.$sum;
              const value =
                typeof sumExpression === "string" && sumExpression.startsWith("$")
                  ? document[sumExpression.slice(1)]
                  : sumExpression;
              if (typeof value !== "number") {
                throw new Error("fake-db: $sum must resolve to a number.");
              }
              result[field] = Number(result[field]) + value;
            }
          }

          results = [...groups.values()];
          continue;
        }

        throw new Error("fake-db: unsupported aggregation stage.");
      }

      return {
        toArray: async () => results.map((document) => ({ ...document })),
      };
    },

    async createIndexes(specs: readonly FakeIndexSpec[]): Promise<string[]> {
      for (const spec of specs) {
        const already = indexes.find((index) => index.name === spec.name);
        if (already) continue;

        // A unique index cannot be created over data that already violates it.
        for (const document of docs) {
          assertInsertAllowed([spec], docs.filter((entry) => entry !== document), document);
        }
        indexes.push({ ...spec, key: { ...spec.key } });
      }
      return specs.map((spec) => spec.name ?? "");
    },

    listIndexes() {
      return {
        toArray: async () =>
          indexes.map((index) => ({
            ...index,
            name: index.name ?? "_id_",
          })),
      };
    },
  };

  return collection;
}

export function createFakeDb(): FakeDb {
  const collections = new Map<string, FakeCollection>();

  return {
    collection(name: string): FakeCollection {
      const existing = collections.get(name);
      if (existing) return existing;
      const created = createCollection();
      collections.set(name, created);
      return created;
    },
  };
}

let current: FakeDb | null = null;

/**
 * Swaps in a brand-new empty database. Called from `beforeEach` so no test
 * can observe another test's orders or seeded listings.
 */
export function resetFakeDb(): FakeDb {
  current = createFakeDb();
  return current;
}

/** The database the mocked `getDB()` hands to the service. */
export function getFakeDb(): FakeDb {
  if (!current) current = createFakeDb();
  return current;
}
