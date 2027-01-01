
import { Router } from "express";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { auth } from "../config/auth.js";
import { requireAuth } from "../middlewares/require-auth.js";
import { requireRole } from "../middlewares/require-role.js";
import { createOrderCheckout } from "../services/stripe-checkout.service.js";
import {
  OrderError,
  createOrder,
  getOrderById,
  listMyOrders,
  listSellerSales,
  updateSellerOrderStatus,
} from "../services/order.service.js";
import type { AuthSession } from "../types/express.js";

type AuthedHandler = (
  req: Request,
  res: Response,
  session: AuthSession,
  next: NextFunction
) => Promise<void>;

function withSession(handler: AuthedHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const session = req.authSession;

    if (!session) {
      res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
      return;
    }

    void handler(req, res, session, next).catch(next);
  };
}

export function createOrderRouter(authInstance: typeof auth): Router {
  const router = Router();
  const authenticated = requireAuth(authInstance);
  const sellerOnly = requireRole("seller");

  /* ---------------- Buyer ---------------- */

  router.post(
    "/",
    authenticated,
    withSession(async (req, res, session) => {
      const order = await createOrder(session, req.body);
      res.status(201).json({ success: true, order });
    })
  );

  router.get(
    "/mine",
    authenticated,
    withSession(async (req, res, session) => {
      const orders = await listMyOrders(session, req.query);
      res.status(200).json({ success: true, orders });
    })
  );

  router.get(
    "/sales",
    authenticated,
    sellerOnly,
    withSession(async (req, res, session) => {
      const result = await listSellerSales(session, req.query);
      res.status(200).json({ success: true, ...result });
    })
  );

  router.patch(
    "/:id/status",
    authenticated,
    sellerOnly,
    withSession(async (req, res, session) => {
      const order = await updateSellerOrderStatus(session, req.params.id, req.body);
      res.status(200).json({ success: true, order });
    })
  );

  // Create or reuse a Stripe Checkout Session for the buyer's order.
  router.post(
    "/:id/checkout",
    authenticated,
    withSession(async (req, res, session) => {
      const orderId = req.params.id;

      if (typeof orderId !== "string") {
        throw new OrderError(400, "Invalid order id.");
      }

      const result = await createOrderCheckout(
        session.user.id,
        orderId
      );

      res.status(200).json({
        success: true,
        checkoutUrl: result.checkoutUrl,
        sessionId: result.sessionId,
      });
    })
  );

  // Buyer, seller or admin.
  router.get(
    "/:id",
    authenticated,
    withSession(async (req, res, session) => {
      const order = await getOrderById(session, req.params.id);
      res.status(200).json({ success: true, order });
    })
  );

  /* ---------------- Errors ---------------- */

  router.use(
    (
      error: unknown,
      _req: Request,
      res: Response,
      next: NextFunction
    ): void => {
      if (res.headersSent) {
        next(error);
        return;
      }

      if (error instanceof OrderError) {
        res.status(error.status).json({
          success: false,
          message: error.message,
        });
        return;
      }

      console.error("Unexpected order error:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error.",
      });
    }
  );

  return router;
}