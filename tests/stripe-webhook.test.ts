import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type Stripe from "stripe";
import { getFakeDb, resetFakeDb, type FakeDocument } from "./helpers/fake-db.js";

vi.mock("../src/config/database.js", async () => {
  const { getFakeDb } = await import("./helpers/fake-db.js");
  return { getDB: () => getFakeDb() };
});

const ORDER_ID = "656f00000000000000000201";
const BUYER_ID = "656f000000000000000000a1";
const SELLER_ID = "656f000000000000000000c3";
const LISTING_ID = "656f00000000000000000101";
const SESSION_ID = "cs_test_bechedaw";

function seedOrder(status: "shipped" | "delivered" | "pending"): void {
  const order: FakeDocument = {
    _id: new ObjectId(ORDER_ID),
    buyerId: BUYER_ID,
    sellerId: SELLER_ID,
    listingId: LISTING_ID,
    listingSnapshot: {
      title: "Vintage film camera",
      images: [],
      location: "Dhaka",
      price: 120,
    },
    amount: 120,
    amountCents: 12000,
    currency: "usd",
    status,
    activeListingId: LISTING_ID,
    stripeSessionId: SESSION_ID,
    paidAt: new Date("2026-12-10T00:00:00.000Z"),
    cancelledAt: null,
    createdAt: new Date("2026-12-10T00:00:00.000Z"),
    updatedAt: new Date("2026-12-10T00:00:00.000Z"),
  };
  getFakeDb().collection("order").docs.push(order);
}

function checkoutCompletedEvent(
  eventId: string,
  amountTotal = 12000
): Stripe.Event {
  const session = {
    id: SESSION_ID,
    object: "checkout.session",
    payment_status: "paid",
    amount_total: amountTotal,
    currency: "usd",
    metadata: {
      orderId: ORDER_ID,
      buyerId: BUYER_ID,
      listingId: LISTING_ID,
    },
  } as unknown as Stripe.Checkout.Session;

  return {
    id: eventId,
    type: "checkout.session.completed",
    data: { object: session },
  } as Stripe.Event;
}

beforeEach(() => {
  resetFakeDb();
});

describe("Stripe checkout success webhook retries", () => {
  it.each(["shipped", "delivered"] as const)(
    "treats a successful payment retry as idempotent after %s",
    async (status) => {
      seedOrder(status);
      const { handleStripeEvent } = await import("../src/services/stripe-webhook.service.js");

      await expect(
        handleStripeEvent(checkoutCompletedEvent(`evt_retry_${status}`))
      ).resolves.toEqual({ handled: true });

      expect(getFakeDb().collection("order").docs[0].status).toBe(status);
      expect(getFakeDb().collection("stripeWebhookEvent").docs).toHaveLength(1);
    }
  );

  it("continues to reject a successful webhook whose amount does not match the order", async () => {
    seedOrder("shipped");
    const { handleStripeEvent } = await import("../src/services/stripe-webhook.service.js");

    await expect(
      handleStripeEvent(checkoutCompletedEvent("evt_wrong_amount", 11999))
    ).rejects.toThrow("Stripe Checkout payment does not match the Bechedaw order.");

    expect(getFakeDb().collection("stripeWebhookEvent").docs).toHaveLength(0);
  });

  it("still advances a pending order to paid", async () => {
    seedOrder("pending");
    const { handleStripeEvent } = await import("../src/services/stripe-webhook.service.js");

    await expect(
      handleStripeEvent(checkoutCompletedEvent("evt_first_delivery"))
    ).resolves.toEqual({ handled: true });

    expect(getFakeDb().collection("order").docs[0].status).toBe("paid");
  });
});
