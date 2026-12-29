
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
    const { ensureSellerApplicationIndexes } = await import(
      "./services/seller-application.service.js"
    );
    const { createListingRouter } = await import("./routes/listing.routes.js");
    const { ensureListingIndexes } = await import(
      "./services/listing.service.js"
    );
    const { createAssistantRouter } = await import(
      "./routes/assistant.routes.js"
    );

    // Required for the unique partial index that blocks duplicate pending
    // applications. A throw here aborts startup (see the catch below).
    await ensureSellerApplicationIndexes();

    // Required for the browse/moderation indexes behind the listing API.
    // A throw here also aborts startup.
    await ensureListingIndexes();

    // Better Auth must be mounted before express.json().
    app.all("/api/auth/*splat", toNodeHandler(auth));

    // The AI assistant is mounted before the app-level express.json() so it
    // owns its body parsing: malformed or oversized JSON then fails inside
    // the router and is answered with this API's JSON error contract rather
    // than Express' default HTML error page (which can leak stack traces).
    // It is a public, rate-limited endpoint — no session required.
    app.use("/api/assistant", createAssistantRouter());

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

    // Authenticated user routes (e.g. GET /api/users/me).
    app.use("/api/users", createUserRouter(auth));

    // Admin-only dashboard statistics (GET /api/admin/stats).
    app.use("/api/admin", createAdminRouter(auth));

    // Seller applications: applicants submit/track, admins review.
    app.use("/api/seller-applications", createSellerApplicationRouter(auth));

    // Listings: sellers manage their own, admins moderate, public browses
    // approved only.
    app.use("/api/listings", createListingRouter(auth));

    app.listen(PORT, () => {
      console.log(`Bechedaw server running on port ${PORT}`);
    });
  } catch (error) {
    console.error("Failed to start Bechedaw server:", error);
    process.exit(1);
  }
}

void startServer();
