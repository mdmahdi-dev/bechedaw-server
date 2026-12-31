
import { ObjectId } from "mongodb";
import { getDB } from "../config/database.js";
import { getStripeClient } from "../config/stripe.js";
import { OrderError } from "./order.service.js";
import type { OrderDocument } from "../types/order.js";

const ORDER_COLLECTION = "order";
const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;

function getCheckoutUrls(orderId: string): {
    successUrl: string;
    cancelUrl: string;
} {
    const clientUrl = process.env.CLIENT_URL;

    if (!clientUrl) {
        throw new Error("CLIENT_URL is not configured.");
    }

    let baseUrl: URL;

    try {
        baseUrl = new URL(clientUrl);
    } catch {
        throw new Error("CLIENT_URL is not a valid URL.");
    }

    if (
        !["http:", "https:"].includes(baseUrl.protocol) ||
        baseUrl.username ||
        baseUrl.password
    ) {
        throw new Error("CLIENT_URL must be a valid HTTP or HTTPS URL.");
    }

    return {
        successUrl: `${baseUrl.origin}/dashboard/user/orders?payment=success&session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${baseUrl.origin}/dashboard/user/orders?payment=cancelled&order_id=${encodeURIComponent(orderId)}`,
    };
}

/**
 * Creates a Stripe Checkout Session for an existing pending order.
 *
 * All payment details are taken from the saved server-side order.
 * The buyer cannot provide or modify the amount through this endpoint.
 */
export async function createOrderCheckout(
    buyerId: string,
    rawOrderId: string
): Promise<{ checkoutUrl: string; sessionId: string }> {
    if (!OBJECT_ID_PATTERN.test(rawOrderId)) {
        throw new OrderError(400, "Invalid order id.");
    }

    const orderId = new ObjectId(rawOrderId);
    const orders = getDB().collection<OrderDocument>(ORDER_COLLECTION);

    const order = await orders.findOne({
        _id: orderId,
        buyerId,
    });

    if (!order) {
        throw new OrderError(404, "Order not found.");
    }

    if (order.status !== "pending") {
        throw new OrderError(
            409,
            "Only pending orders can proceed to checkout."
        );
    }

    if (
        !Number.isSafeInteger(order.amountCents) ||
        order.amountCents <= 0
    ) {
        throw new Error("Order has an invalid payment amount.");
    }

    const stripe = getStripeClient();

    // Reuse an existing open Checkout Session instead of creating duplicates.
    if (order.stripeSessionId) {
        const existingSession = await stripe.checkout.sessions.retrieve(
            order.stripeSessionId
        );

        if (existingSession.status === "open" && existingSession.url) {
            return {
                checkoutUrl: existingSession.url,
                sessionId: existingSession.id,
            };
        }

        if (existingSession.status === "expired") {
            await orders.updateOne(
                {
                    _id: order._id,
                    buyerId,
                    stripeSessionId: existingSession.id,
                    status: "pending",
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

            throw new OrderError(
                409,
                "This checkout session expired. Please place a new order."
            );
        }

        throw new OrderError(
            409,
            "The existing checkout session is no longer available."
        );
    }

    const { successUrl, cancelUrl } = getCheckoutUrls(
        order._id.toHexString()
    );

    const session = await stripe.checkout.sessions.create(
        {
            mode: "payment",
            line_items: [
                {
                    price_data: {
                        currency: order.currency,
                        unit_amount: order.amountCents,
                        product_data: {
                            name: order.listingSnapshot.title,
                        },
                    },
                    quantity: 1,
                },
            ],
            client_reference_id: order._id.toHexString(),
            metadata: {
                orderId: order._id.toHexString(),
                buyerId: order.buyerId,
                listingId: order.listingId,
            },
            success_url: successUrl,
            cancel_url: cancelUrl,
        },
        {
            idempotencyKey: `bechedaw-order-${order._id.toHexString()}`,
        }
    );

    if (!session.url) {
        throw new Error("Stripe did not return a Checkout URL.");
    }

    // Save the Stripe session only while the order is still pending
    // and no other checkout session has been assigned.
    const result = await orders.updateOne(
        {
            _id: order._id,
            buyerId,
            status: "pending",
            stripeSessionId: null,
        },
        {
            $set: {
                stripeSessionId: session.id,
                updatedAt: new Date(),
            },
        }
    );

    if (result.modifiedCount !== 1) {
        const latestOrder = await orders.findOne({
            _id: order._id,
            buyerId,
        });

        if (latestOrder?.stripeSessionId === session.id) {
            return {
                checkoutUrl: session.url,
                sessionId: session.id,
            };
        }

        throw new OrderError(
            409,
            "The order changed while checkout was being created. Please try again."
        );
    }

    return {
        checkoutUrl: session.url,
        sessionId: session.id,
    };
}
