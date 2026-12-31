
import type Stripe from "stripe";
import { Router } from "express";
import type { Request, Response } from "express";
import {
    StripeConfigurationError,
    StripeSignatureError,
    constructStripeWebhookEvent,
} from "../config/stripe.js";
import { handleStripeEvent } from "../services/stripe-webhook.service.js";

export function createStripeWebhookRouter(): Router {
    const router = Router();

    router.post("/", async (req: Request, res: Response) => {
        const signature = req.headers["stripe-signature"];

        if (typeof signature !== "string") {
            res.status(400).json({
                success: false,
                received: false,
                message: "Missing Stripe signature.",
            });
            return;
        }

        let event: Stripe.Event;

        try {
            event = constructStripeWebhookEvent(req.body, signature);
        } catch (error) {
            if (error instanceof StripeSignatureError) {
                res.status(400).json({
                    success: false,
                    received: false,
                    message: "Invalid Stripe webhook signature.",
                });
                return;
            }

            console.error("Stripe webhook verification error:", error);

            res.status(500).json({
                success: false,
                received: false,
                message: error instanceof StripeConfigurationError
                    ? "Stripe webhook is not configured."
                    : "Stripe webhook could not be verified.",
            });
            return;
        }

        try {
            const result = await handleStripeEvent(event);

            res.status(200).json({
                success: true,
                received: true,
                handled: result.handled,
            });
        } catch (error) {
            console.error("Stripe webhook processing error:", error);

            res.status(500).json({
                success: false,
                received: false,
                message: "Stripe webhook processing failed.",
            });
        }
    });

    return router;
}
