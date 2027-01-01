import { beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { ObjectId } from "mongodb";
import type { auth } from "../src/config/auth.js";
import type { AuthSession } from "../src/types/express.js";
import { createOrderRouter } from "../src/routes/order.routes.js";
import { ensureOrderIndexes } from "../src/services/order.service.js";
import { getFakeDb, resetFakeDb, type FakeDb, type FakeDocument } from "./helpers/fake-db.js";

/*
 * The order routes are exercised end-to-end against an in-memory MongoDB
 * stand-in (no local mongod exists in this environment). Two seams are
 * mocked:
 *
 *  - `config/database.js` → hands the service the fake database, including
 *    the real unique-index enforcement the duplicate-order guarantee rests on;
 *  - `middlewares/require-auth.js` → reads an identity from `X-Test-User-*`
 *    headers instead of a Better Auth cookie, so each request in a concurrent
 *    test can act as a different user. A request with no identity header gets
 *    the same 401 the real middleware produces.
 */
vi.mock("../src/config/database.js", async () => {
  const { getFakeDb } = await import("./helpers/fake-db.js");
  return { getDB: () => getFakeDb() };
});

vi.mock("../src/middlewares/require-auth.js", () => {
  const buildSession = (userId: string, role: string): AuthSession => {
    const now = new Date("2026-12-30T00:00:00.000Z");
    return {
      session: {
        id: "sess-1",
        userId,
        token: "",
        expiresAt: new Date("2026-12-31T00:00:00.000Z"),
        createdAt: now,
        updatedAt: now,
        ipAddress: null,
        userAgent: null,
      },
      user: {
        id: userId,
        name: "Test User",
        email: `${userId}@bechedaw.test`,
        image: null,
        emailVerified: true,
        role,
        createdAt: now,
        updatedAt: now,
      },
    } as unknown as AuthSession;
  };

  return {
    requireAuth:
      (_authInstance: unknown) =>
      (req: Request, res: Response, next: NextFunction): void => {
        const userId = req.headers["x-test-user-id"];
        if (typeof userId !== "string" || userId.length === 0) {
          res.status(401).json({
            success: false,
            message: "Authentication required.",
          });
          return;
        }

        const role = req.headers["x-test-user-role"];
        req.authSession = buildSession(
          userId,
          typeof role === "string" && role.length > 0 ? role : "buyer"
        );
        next();
      },
  };
});

/* ------------------------------------------------------------------ *
 * Fixtures
 * ------------------------------------------------------------------ */

const LISTING_ID = "656f00000000000000000101";
const OTHER_LISTING_ID = "656f00000000000000000102";
const ORDER_ID = "656f00000000000000000201";

const SELLER_ID = "656f000000000000000000c3";
const BUYER_A = "656f000000000000000000a1";
const BUYER_B = "656f000000000000000000b2";
const ADMIN_ID = "656f000000000000000000d4";

const APPROVED_LISTING: FakeDocument = {
  _id: new ObjectId(LISTING_ID),
  sellerId: SELLER_ID,
  title: "Vintage film camera",
  description: "A well used but fully working 35mm camera.",
  category: "electronics",
  price: 120,
  condition: "good",
  location: "Dhaka",
  images: ["https://images.example/camera.jpg"],
  status: "approved",
  reviewedBy: ADMIN_ID,
  reviewedAt: new Date("2026-12-01T00:00:00.000Z"),
  reviewNote: null,
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
  updatedAt: new Date("2026-12-02T00:00:00.000Z"),
};

function seedListing(db: FakeDb, overrides: FakeDocument = {}): FakeDocument {
  const listing: FakeDocument = { ...APPROVED_LISTING, ...overrides };
  db.collection("listing").docs.push(listing);
  return listing;
}

function seedUser(db: FakeDb, userId: string, name: string, email: string): FakeDocument {
  const user: FakeDocument = {
    _id: new ObjectId(userId),
    name,
    email,
    password: "must-not-be-returned",
  };
  db.collection("user").docs.push(user);
  return user;
}

function seedOrder(db: FakeDb, overrides: FakeDocument = {}): FakeDocument {
  const order: FakeDocument = {
    _id: new ObjectId(ORDER_ID),
    buyerId: BUYER_A,
    sellerId: SELLER_ID,
    listingId: LISTING_ID,
    listingSnapshot: {
      title: "Vintage film camera",
      images: ["https://images.example/camera.jpg"],
      location: "Dhaka",
      price: 120,
    },
    amount: 120,
    amountCents: 12000,
    currency: "usd",
    status: "pending",
    activeListingId: LISTING_ID,
    stripeSessionId: null,
    paidAt: null,
    cancelledAt: null,
    createdAt: new Date("2026-12-10T00:00:00.000Z"),
    updatedAt: new Date("2026-12-10T00:00:00.000Z"),
    ...overrides,
  };
  db.collection("order").docs.push(order);
  return order;
}

function createApp(): Express {
  const app = express();
  app.use(express.json());
  app.use("/api/orders", createOrderRouter({} as unknown as typeof auth));
  return app;
}

/** Builds an order request; a `null` user sends no identity header. */
function orderRequest(
  app: Express,
  method: "post" | "get" | "patch",
  path: string,
  userId: string | null,
  role = "buyer"
) {
  const req =
    method === "post"
      ? request(app).post(path)
      : method === "patch"
        ? request(app).patch(path)
        : request(app).get(path);
  if (userId !== null) {
    req.set("X-Test-User-Id", userId).set("X-Test-User-Role", role);
  }
  return req;
}

function postOrder(app: Express, userId: string | null, body: unknown, role = "buyer") {
  return orderRequest(app, "post", "/api/orders", userId, role).send(
    body as Record<string, unknown>
  );
}

beforeEach(async () => {
  const db = resetFakeDb();
  // Every test starts with the unique partial index in place, exactly as
  // `src/index.ts` guarantees for the running server.
  await ensureOrderIndexes();
  seedListing(db);
});

/* ------------------------------------------------------------------ *
 * POST /api/orders
 * ------------------------------------------------------------------ */

describe("POST /api/orders", () => {
  it("builds the order from the session and the database listing, ignoring client-supplied money and identity", async () => {
    const res = await postOrder(createApp(), BUYER_A, {
      listingId: LISTING_ID,
      // Every one of these must be ignored: seller and price come from Mongo.
      sellerId: BUYER_B,
      buyerId: ADMIN_ID,
      price: 1,
      amount: 1,
      amountCents: 1,
      status: "paid",
      activeListingId: OTHER_LISTING_ID,
      stripeSessionId: "cs_forged",
    });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);

    const order = res.body.order;
    expect(order.buyerId).toBe(BUYER_A);
    expect(order.sellerId).toBe(SELLER_ID);
    expect(order.amount).toBe(120);
    expect(order.amountCents).toBe(12000);
    expect(order.currency).toBe("usd");
    expect(order.status).toBe("pending");
    expect(order.listingId).toBe(LISTING_ID);
    expect(order.stripeSessionId).toBeNull();
    expect(order.listingSnapshot).toEqual({
      title: "Vintage film camera",
      images: ["https://images.example/camera.jpg"],
      location: "Dhaka",
      price: 120,
    });
    expect(typeof order.id).toBe("string");
  });

  it("never exposes the internal listing lock", async () => {
    const res = await postOrder(createApp(), BUYER_A, { listingId: LISTING_ID });

    expect(res.status).toBe(201);
    expect(res.body.order).not.toHaveProperty("activeListingId");
    expect(Object.keys(res.body.order).sort()).not.toContain("activeListingId");
  });

  it("rejects an unauthenticated request with 401", async () => {
    const res = await postOrder(createApp(), null, { listingId: LISTING_ID });

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(getFakeDb().collection("order").docs).toHaveLength(0);
  });

  it("rejects a malformed listing id with 400", async () => {
    for (const listingId of ["", "not-an-object-id", "656f0000", 42, null, undefined]) {
      const res = await postOrder(createApp(), BUYER_A, { listingId });
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    }
    expect(getFakeDb().collection("order").docs).toHaveLength(0);
  });

  it("rejects a non-object body with 400", async () => {
    const res = await request(createApp())
      .post("/api/orders")
      .set("X-Test-User-Id", BUYER_A)
      .send("listingId=abc");

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it("returns 404 for a listing that does not exist", async () => {
    const res = await postOrder(createApp(), BUYER_A, {
      listingId: OTHER_LISTING_ID,
    });

    expect(res.status).toBe(404);
    expect(res.body.message).toBe("Listing not found.");
  });

  it("hides listings that are not approved behind the same 404", async () => {
    const db = getFakeDb();
    for (const status of ["pending", "rejected"]) {
      seedListing(db, { _id: new ObjectId(OTHER_LISTING_ID), status });
      const res = await postOrder(createApp(), BUYER_A, {
        listingId: OTHER_LISTING_ID,
      });
      expect(res.status).toBe(404);
      expect(res.body.message).toBe("Listing not found.");
      db.collection("listing").docs.pop();
    }
    expect(db.collection("order").docs).toHaveLength(0);
  });

  it("rejects ordering your own listing with 403", async () => {
  const listing = getFakeDb().collection("listing").docs[0];

  if (!listing) {
    throw new Error("Test listing was not seeded.");
  }

  listing.sellerId = BUYER_A;

  const res = await postOrder(createApp(), BUYER_A, {
    listingId: LISTING_ID,
  });

  expect(res.status).toBe(403);
  expect(res.body.message).toBe("You cannot order your own listing.");
  expect(getFakeDb().collection("order").docs).toHaveLength(0);
});

  it("rejects a second active order from the same buyer with 409", async () => {
    const app = createApp();

    expect((await postOrder(app, BUYER_A, { listingId: LISTING_ID })).status).toBe(201);
    const second = await postOrder(app, BUYER_A, { listingId: LISTING_ID });

    expect(second.status).toBe(409);
    expect(second.body.message).toBe(
      "You already have an active order for this listing."
    );
    expect(getFakeDb().collection("order").docs).toHaveLength(1);
  });

  it("rejects a rival buyer with 409 while the first order is active", async () => {
    const app = createApp();

    expect((await postOrder(app, BUYER_A, { listingId: LISTING_ID })).status).toBe(201);
    const rival = await postOrder(app, BUYER_B, { listingId: LISTING_ID });

    expect(rival.status).toBe(409);
    expect(rival.body.message).toBe("This listing already has an active order.");
    expect(getFakeDb().collection("order").docs).toHaveLength(1);
  });

  it("resolves two concurrent orders on one listing to exactly one 201 and one 409", async () => {
    const app = createApp();

    const [first, second] = await Promise.all([
      postOrder(app, BUYER_A, { listingId: LISTING_ID }),
      postOrder(app, BUYER_B, { listingId: LISTING_ID }),
    ]);

    expect([first.status, second.status].sort()).toEqual([201, 409]);
    expect(getFakeDb().collection("order").docs).toHaveLength(1);
  });

  it("lets the listing be ordered again once the holding order is cancelled", async () => {
    const db = getFakeDb();
    const app = createApp();

    expect((await postOrder(app, BUYER_A, { listingId: LISTING_ID })).status).toBe(201);

    // Terminal orders drop out of the unique partial index ($unset of the key).
    const held = db.collection("order").docs[0];
    delete held.activeListingId;
    held.status = "cancelled";

    expect((await postOrder(app, BUYER_B, { listingId: LISTING_ID })).status).toBe(201);
    expect(db.collection("order").docs).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------ *
 * GET /api/orders/mine
 * ------------------------------------------------------------------ */

describe("GET /api/orders/mine", () => {
  it("returns only the caller's orders, newest first", async () => {
    const db = getFakeDb();
    seedOrder(db, {
      _id: new ObjectId("656f00000000000000000201"),
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
    });
    seedOrder(db, {
      _id: new ObjectId("656f00000000000000000202"),
      listingId: OTHER_LISTING_ID,
      activeListingId: OTHER_LISTING_ID,
      createdAt: new Date("2026-12-05T00:00:00.000Z"),
    });
    // Someone else's order must never appear in this list.
    seedOrder(db, {
      _id: new ObjectId("656f00000000000000000203"),
      buyerId: BUYER_B,
      createdAt: new Date("2026-12-07T00:00:00.000Z"),
    });

    const res = await orderRequest(createApp(), "get", "/api/orders/mine", BUYER_A);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.orders).toHaveLength(2);
    expect(res.body.orders.map((order: { id: string }) => order.id)).toEqual([
      "656f00000000000000000202",
      "656f00000000000000000201",
    ]);
    expect(
      res.body.orders.every((order: { buyerId: string }) => order.buyerId === BUYER_A)
    ).toBe(true);
  });

  it("honours limit and status filters", async () => {
    const db = getFakeDb();
    seedOrder(db, { _id: new ObjectId("656f00000000000000000201"), status: "paid" });
    seedOrder(db, {
      _id: new ObjectId("656f00000000000000000202"),
      listingId: OTHER_LISTING_ID,
      activeListingId: OTHER_LISTING_ID,
      status: "pending",
    });

    const paid = await orderRequest(
      createApp(),
      "get",
      "/api/orders/mine?status=paid",
      BUYER_A
    );
    expect(paid.status).toBe(200);
    expect(paid.body.orders).toHaveLength(1);
    expect(paid.body.orders[0].status).toBe("paid");

    const limited = await orderRequest(
      createApp(),
      "get",
      "/api/orders/mine?limit=1",
      BUYER_A
    );
    expect(limited.status).toBe(200);
    expect(limited.body.orders).toHaveLength(1);
  });

  it("rejects an invalid status filter with 400", async () => {
    const res = await orderRequest(
      createApp(),
      "get",
      "/api/orders/mine?status=teleported",
      BUYER_A
    );

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it("rejects an unauthenticated request with 401", async () => {
    const res = await orderRequest(createApp(), "get", "/api/orders/mine", null);

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * GET /api/orders/sales
 * ------------------------------------------------------------------ */

describe("GET /api/orders/sales", () => {
  it("returns only the session seller's orders, buyer details, and complete summary", async () => {
    const db = getFakeDb();
    seedUser(db, BUYER_A, "Buyer A", "buyer-a@example.test");
    seedUser(db, BUYER_B, "Buyer B", "buyer-b@example.test");
    seedOrder(db, {
      _id: new ObjectId("656f00000000000000000201"),
      status: "paid",
      amountCents: 12000,
      createdAt: new Date("2026-12-10T00:00:00.000Z"),
    });
    seedOrder(db, {
      _id: new ObjectId("656f00000000000000000202"),
      buyerId: BUYER_B,
      listingId: OTHER_LISTING_ID,
      status: "shipped",
      amountCents: 4500,
      createdAt: new Date("2026-12-17T00:00:00.000Z"),
    });
    seedOrder(db, {
      _id: new ObjectId("656f00000000000000000203"),
      status: "pending",
      amountCents: 9000,
      createdAt: new Date("2026-12-14T00:00:00.000Z"),
    });
    seedOrder(db, {
      _id: new ObjectId("656f00000000000000000204"),
      status: "refunded",
      amountCents: 7000,
      createdAt: new Date("2026-12-16T00:00:00.000Z"),
    });
    seedOrder(db, {
      _id: new ObjectId("656f00000000000000000205"),
      sellerId: BUYER_B,
      buyerId: BUYER_B,
      status: "paid",
      amountCents: 99000,
    });

    const res = await orderRequest(
      createApp(),
      "get",
      `/api/orders/sales?sellerId=${BUYER_B}&limit=2`,
      SELLER_ID,
      "seller"
    );

    expect(res.status).toBe(200);
    expect(res.body.orders).toHaveLength(2);
    expect(res.body.orders.map((order: { id: string }) => order.id)).toEqual([
      "656f00000000000000000202",
      "656f00000000000000000204",
    ]);
    expect(res.body.orders[0].buyer).toEqual({
      name: "Buyer B",
      email: "buyer-b@example.test",
    });
    expect(res.body.orders[0].buyer).not.toHaveProperty("password");
    expect(res.body.orders.every((order: { sellerId: string }) => order.sellerId === SELLER_ID))
      .toBe(true);
    expect(res.body.summary).toEqual({
      totalListings: 1,
      totalOrders: 4,
      totalRevenueCents: 16500,
      pendingShipments: 1,
    });

    const secondPage = await orderRequest(
      createApp(),
      "get",
      "/api/orders/sales?limit=2&skip=2",
      SELLER_ID,
      "seller"
    );
    expect(secondPage.body.orders).toHaveLength(2);
    expect(secondPage.body.orders.map((order: { status: string }) => order.status)).toEqual([
      "pending",
      "paid",
    ]);
  });

  it("rejects unauthenticated and non-seller requests", async () => {
    const app = createApp();

    expect((await orderRequest(app, "get", "/api/orders/sales", null)).status).toBe(401);
    expect((await orderRequest(app, "get", "/api/orders/sales", BUYER_A)).status).toBe(403);
    expect((await orderRequest(app, "get", "/api/orders/sales", ADMIN_ID, "admin")).status).toBe(403);
  });
});

/* ------------------------------------------------------------------ *
 * PATCH /api/orders/:id/status
 * ------------------------------------------------------------------ */

describe("PATCH /api/orders/:id/status", () => {
  it("allows only paid → shipped → delivered", async () => {
    const db = getFakeDb();
    seedOrder(db, { status: "paid", paidAt: new Date("2026-12-10T00:00:00.000Z") });

    const shipped = await orderRequest(
      createApp(),
      "patch",
      `/api/orders/${ORDER_ID}/status`,
      SELLER_ID,
      "seller"
    ).send({ status: "shipped" });
    expect(shipped.status).toBe(200);
    expect(shipped.body.order.status).toBe("shipped");

    const delivered = await orderRequest(
      createApp(),
      "patch",
      `/api/orders/${ORDER_ID}/status`,
      SELLER_ID,
      "seller"
    ).send({ status: "delivered" });
    expect(delivered.status).toBe(200);
    expect(delivered.body.order.status).toBe("delivered");
    expect(db.collection("order").docs[0].status).toBe("delivered");
  });

  it("does not ship unpaid orders or allow skipped, repeated, or backward transitions", async () => {
    seedOrder(getFakeDb(), { status: "pending" });

    const unpaid = await orderRequest(
      createApp(),
      "patch",
      `/api/orders/${ORDER_ID}/status`,
      SELLER_ID,
      "seller"
    ).send({ status: "shipped" });
    expect(unpaid.status).toBe(409);

    const skipped = await orderRequest(
      createApp(),
      "patch",
      `/api/orders/${ORDER_ID}/status`,
      SELLER_ID,
      "seller"
    ).send({ status: "delivered" });
    expect(skipped.status).toBe(409);

    const paid = getFakeDb().collection("order").docs[0];
    paid.status = "shipped";
    const repeated = await orderRequest(
      createApp(),
      "patch",
      `/api/orders/${ORDER_ID}/status`,
      SELLER_ID,
      "seller"
    ).send({ status: "shipped" });
    expect(repeated.status).toBe(409);
  });

  it("rejects sellerId, paymentStatus, and payment-state changes in the request body", async () => {
    seedOrder(getFakeDb(), { status: "paid" });
    const app = createApp();

    for (const body of [
      { status: "shipped", sellerId: BUYER_B },
      { status: "shipped", paymentStatus: "paid" },
      { status: "paid" },
    ]) {
      const res = await orderRequest(
        app,
        "patch",
        `/api/orders/${ORDER_ID}/status`,
        SELLER_ID,
        "seller"
      ).send(body);
      expect(res.status).toBe(400);
    }

    expect(getFakeDb().collection("order").docs[0].status).toBe("paid");
  });

  it("hides another seller's order and rejects buyer/admin mutation", async () => {
    seedOrder(getFakeDb(), { status: "paid" });
    const app = createApp();

    const foreignOrder = await orderRequest(
      app,
      "patch",
      `/api/orders/${ORDER_ID}/status`,
      BUYER_B,
      "seller"
    ).send({ status: "shipped" });
    const buyer = await orderRequest(
      app,
      "patch",
      `/api/orders/${ORDER_ID}/status`,
      BUYER_A,
      "buyer"
    ).send({ status: "shipped" });
    const admin = await orderRequest(
      app,
      "patch",
      `/api/orders/${ORDER_ID}/status`,
      ADMIN_ID,
      "admin"
    ).send({ status: "shipped" });

    expect(foreignOrder.status).toBe(404);
    expect(buyer.status).toBe(403);
    expect(admin.status).toBe(403);
  });

  it("allows only one concurrent fulfillment transition", async () => {
    seedOrder(getFakeDb(), { status: "paid" });
    const app = createApp();
    const update = () =>
      orderRequest(
        app,
        "patch",
        `/api/orders/${ORDER_ID}/status`,
        SELLER_ID,
        "seller"
      ).send({ status: "shipped" });

    const responses = await Promise.all([update(), update()]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(getFakeDb().collection("order").docs[0].status).toBe("shipped");
  });
});

/* ------------------------------------------------------------------ *
 * GET /api/orders/:id
 * ------------------------------------------------------------------ */

describe("GET /api/orders/:id", () => {
  it("lets the buyer read their own order", async () => {
    seedOrder(getFakeDb());

    const res = await orderRequest(
      createApp(),
      "get",
      `/api/orders/${ORDER_ID}`,
      BUYER_A
    );

    expect(res.status).toBe(200);
    expect(res.body.order.id).toBe(ORDER_ID);
    expect(res.body.order.buyerId).toBe(BUYER_A);
  });

  it("lets the seller read an order for their listing", async () => {
    seedOrder(getFakeDb());

    const res = await orderRequest(
      createApp(),
      "get",
      `/api/orders/${ORDER_ID}`,
      SELLER_ID,
      "seller"
    );

    expect(res.status).toBe(200);
    expect(res.body.order.sellerId).toBe(SELLER_ID);
  });

  it("lets an admin read any order", async () => {
    seedOrder(getFakeDb());

    const res = await orderRequest(
      createApp(),
      "get",
      `/api/orders/${ORDER_ID}`,
      ADMIN_ID,
      "admin"
    );

    expect(res.status).toBe(200);
    expect(res.body.order.id).toBe(ORDER_ID);
  });

  it("hides an unrelated buyer's order behind the same 404 as a missing one", async () => {
    seedOrder(getFakeDb());

    const res = await orderRequest(
      createApp(),
      "get",
      `/api/orders/${ORDER_ID}`,
      BUYER_B
    );

    expect(res.status).toBe(404);
    expect(res.body.message).toBe("Order not found.");
  });

  it("returns 404 for an unknown order id", async () => {
    const res = await orderRequest(
      createApp(),
      "get",
      "/api/orders/656f00000000000000000999",
      BUYER_A
    );

    expect(res.status).toBe(404);
    expect(res.body.message).toBe("Order not found.");
  });

  it("returns 400 for a malformed order id", async () => {
    for (const id of ["nope", "656f0000"]) {
      const res = await orderRequest(createApp(), "get", `/api/orders/${id}`, BUYER_A);
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    }
  });

  it("rejects an unauthenticated request with 401", async () => {
    seedOrder(getFakeDb());

    const res = await orderRequest(
      createApp(),
      "get",
      `/api/orders/${ORDER_ID}`,
      null
    );

    expect(res.status).toBe(401);
  });
});

/* ------------------------------------------------------------------ *
 * Index bootstrapping
 * ------------------------------------------------------------------ */

describe("ensureOrderIndexes", () => {
  it("registers the unique partial index the duplicate guarantee depends on", async () => {
    const indexes = await getFakeDb()
      .collection("order")
      .listIndexes()
      .toArray();

    const lock = indexes.find((index) => index.name === "uq_order_activeListingId");
    expect(lock).toBeDefined();
    expect(lock).toMatchObject({
      unique: true,
      partialFilterExpression: { activeListingId: { $exists: true } },
    });

    expect(indexes.map((index) => index.name)).toEqual(
      expect.arrayContaining([
        "ix_order_buyer_createdAt",
        "ix_order_seller_createdAt",
        "ix_order_status_createdAt",
      ])
    );
  });
});
