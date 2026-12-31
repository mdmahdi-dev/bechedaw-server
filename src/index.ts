
import dotenv from "dotenv";
import dns from "node:dns";

dotenv.config();

// Use public DNS servers for MongoDB Atlas SRV lookups.
dns.setServers(["1.1.1.1", "8.8.8.8"]);

async function startServer(): Promise<void> {
  const { default: express } = await import("express");
  const { default: cors } = await import("cors");
  const databaseModule = await import("./config/database.js");

  const app = express();
  const PORT = Number(process.env.PORT) || 5000;

  app.use(
    cors({
      origin: process.env.CLIENT_URL || "http://localhost:3000",
      credentials: true,
    })
  );

  try {
    // Connect to MongoDB before initializing Better Auth.
    await databaseModule.connectDB();

    const { auth } = await import("./config/auth.js");
    const { toNodeHandler } = await import("better-auth/node");

    const { createUserRouter } = await import("./routes/user.routes.js");
    const { createAdminRouter } = await import("./routes/admin.routes.js");
    const { createSellerApplicationRouter } = await import(
      "./routes/seller-application.routes.js"
    );
    const { createListingRouter } = await import("./routes/listing.routes.js");
    const { createOrderRouter } = await import("./routes/order.routes.js");
    const { createAssistantRouter } = await import(
      "./routes/assistant.routes.js"
    );
    const { createStripeWebhookRouter } = await import(
      "./routes/stripe-webhook.routes.js"
    );

    const { ensureSellerApplicationIndexes } = await import(
      "./services/seller-application.service.js"
    );
    const { ensureListingIndexes } = await import(
      "./services/listing.service.js"
    );
    const { ensureOrderIndexes } = await import(
      "./services/order.service.js"
    );
    const { ensureStripeWebhookIndexes } = await import(
      "./services/stripe-webhook.service.js"
    );

    // Initialize required database indexes before accepting requests.
    await ensureSellerApplicationIndexes();
    await ensureListingIndexes();
    await ensureOrderIndexes();
    await ensureStripeWebhookIndexes();

    // Better Auth must be mounted before express.json().
    app.all("/api/auth/*splat", toNodeHandler(auth));

    // Public, rate-limited AI assistant endpoint.
    app.use("/api/assistant", createAssistantRouter());

    // Stripe requires the original raw request body for signature verification.
    // This must be mounted before the application-wide JSON parser.
    app.use(
      "/api/webhooks/stripe",
      express.raw({ type: "application/json" }),
      createStripeWebhookRouter()
    );

    // Parse JSON bodies for the remaining API routes.
    app.use(express.json());

    app.get("/", (_req, res) => {
      res.status(200).json({
        success: true,
        message: "Welcome to Bechedaw API!",
      });
    });

    app.get("/api/health", (_req, res) => {
      res.status(200).json({
        success: true,
        message: "Bechedaw server is healthy.",
      });
    });

    // Authenticated user routes.
    app.use("/api/users", createUserRouter(auth));

    // Admin dashboard and management routes.
    app.use("/api/admin", createAdminRouter(auth));

    // Seller application routes.
    app.use(
      "/api/seller-applications",
      createSellerApplicationRouter(auth)
    );

    // Listing management and browsing routes.
    app.use("/api/listings", createListingRouter(auth));

    // Buyer order routes.
    app.use("/api/orders", createOrderRouter(auth));

    app.listen(PORT, () => {
      console.log(`Bechedaw server running on port ${PORT}`);
    });
  } catch (error) {
    console.error("Failed to start Bechedaw server:", error);
    process.exit(1);
  }
}

void startServer();
