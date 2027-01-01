
import { ObjectId } from "mongodb";
import type Stripe from "stripe";
import { getDB } from "../config/database.js";
import type { OrderDocument, OrderStatus } from "../types/order.js";

const ORDER_COLLECTION = "order";
const WEBHOOK_EVENT_COLLECTION = "stripeWebhookEvent";
const PAID_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
    "paid",
    "shipped",
    "delivered",
]);

type StripeWebhookEventDocument = {
    eventId: string;
    eventType: string;
    processedAt: Date;
};

function getOrderId(session: Stripe.Checkout.Session): string | null {
    const orderId = session.metadata?.orderId;

    if (!orderId || !/^[0-9a-fA-F]{24}$/.test(orderId)) {
        return null;
    }

    return orderId.toLowerCase();
}

async function handleCheckoutCompleted(
    session: Stripe.Checkout.Session
): Promise<void> {
    const orderId = getOrderId(session);

    if (!orderId) {
        throw new Error("Stripe Checkout Session has invalid order metadata.");
    }

    if (
        session.payment_status !== "paid" ||
        session.amount_total === null ||
        session.currency === null
    ) {
        // Do not mark an unpaid or incomplete session as paid.
        return;
    }

    const orders = getDB().collection<OrderDocument>(ORDER_COLLECTION);

    const order = await orders.findOne({
        stripeSessionId: session.id,
        _id: new ObjectId(orderId),
    });

    if (!order) {
        throw new Error("No matching Bechedaw order was found for this session.");
    }

    if (
        order.buyerId !== session.metadata?.buyerId ||
        order.listingId !== session.metadata?.listingId ||
        order.amountCents !== session.amount_total ||
        order.currency.toLowerCase() !== session.currency.toLowerCase()
    ) {
        throw new Error("Stripe Checkout payment does not match the Bechedaw order.");
    }

    // A conditional update makes repeated deliveries harmless.
    const result = await orders.updateOne(
        {
            _id: order._id,
            stripeSessionId: session.id,
            status: "pending",
        },
        {
            $set: {
                status: "paid",
                paidAt: new Date(),
                updatedAt: new Date(),
            },
        }
    );

    if (result.modifiedCount !== 1) {
        const latestOrder = await orders.findOne({
            _id: order._id,
            stripeSessionId: session.id,
        });

        if (!latestOrder || !PAID_ORDER_STATUSES.has(latestOrder.status)) {
            throw new Error(
                "Payment succeeded, but the order could not transition to paid status."
            );
        }
    }
}

async function handleCheckoutExpired(
    session: Stripe.Checkout.Session
): Promise<void> {
    const orderId = getOrderId(session);

    if (!orderId) {
        throw new Error("Stripe Checkout Session has invalid order metadata.");
    }

    const { ObjectId } = await import("mongodb");
    const orders = getDB().collection<OrderDocument>(ORDER_COLLECTION);

    await orders.updateOne(
        {
            _id: new ObjectId(orderId),
            stripeSessionId: session.id,
            status: { $in: ["pending", "payment_failed"] },
        },
        {
            $set: {
                status: "cancelled",
                cancelledAt: new Date(),
                updatedAt: new Date(),
            },
            $unset: {
                activeListingId: "",
            },
        }
    );
}

export async function ensureStripeWebhookIndexes(): Promise<void> {
    await getDB()
        .collection<StripeWebhookEventDocument>(WEBHOOK_EVENT_COLLECTION)
        .createIndex(
            { eventId: 1 },
            { unique: true, name: "uq_stripeWebhookEvent_eventId" }
        );
}

export async function handleStripeEvent(
    event: Stripe.Event
): Promise<{ handled: boolean }> {
    const events = getDB().collection<StripeWebhookEventDocument>(
        WEBHOOK_EVENT_COLLECTION
    );

    const alreadyProcessed = await events.findOne({
        eventId: event.id,
    });

    if (alreadyProcessed) {
        return { handled: true };
    }

    switch (event.type) {
        case "checkout.session.completed":
        case "checkout.session.async_payment_succeeded":
            await handleCheckoutCompleted(
                event.data.object as Stripe.Checkout.Session
            );
            break;

        case "checkout.session.expired":
            await handleCheckoutExpired(
                event.data.object as Stripe.Checkout.Session
            );
            break;

        case "checkout.session.async_payment_failed":
            // Leave the active listing lock in place until the session expires.
            break;

        default:
            return { handled: false };
    }

    // Record only after successful processing, so a failed database operation
    // can be retried by Stripe.
    try {
        await events.insertOne({
            eventId: event.id,
            eventType: event.type,
            processedAt: new Date(),
        });
    } catch (error) {
        const code =
            typeof error === "object" && error !== null && "code" in error
                ? (error as { code?: unknown }).code
                : undefined;

        if (code === 11000) {
            return { handled: true };
        }

        throw error;
    }

    return { handled: true };
}
