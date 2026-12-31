
import Stripe from "stripe";

export class StripeConfigurationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "StripeConfigurationError";
    }
}

export class StripeSignatureError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "StripeSignatureError";
    }
}

let stripeClient: Stripe | null = null;

export function getStripeClient(): Stripe {
    const secretKey = process.env.STRIPE_SECRET_KEY;

    if (!secretKey) {
        throw new StripeConfigurationError(
            "STRIPE_SECRET_KEY is not configured."
        );
    }

    if (!stripeClient) {
        stripeClient = new Stripe(secretKey);
    }

    return stripeClient;
}

export function constructStripeWebhookEvent(
    payload: Buffer,
    signature: string | undefined
): Stripe.Event {
    if (!Buffer.isBuffer(payload)) {
        throw new StripeSignatureError("Webhook payload must be a raw Buffer.");
    }

    if (!signature) {
        throw new StripeSignatureError("Stripe signature is missing.");
    }

    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!webhookSecret) {
        throw new StripeConfigurationError(
            "STRIPE_WEBHOOK_SECRET is not configured."
        );
    }

    const stripe = getStripeClient();

    try {
        return stripe.webhooks.constructEvent(
            payload,
            signature,
            webhookSecret
        );
    } catch {
        throw new StripeSignatureError(
            "Stripe webhook signature verification failed."
        );
    }
}
