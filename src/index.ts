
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

    // Better Auth must be mounted before express.json().
    app.all("/api/auth/*splat", toNodeHandler(auth));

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

    app.listen(PORT, () => {
      console.log(`Bechedaw server running on port ${PORT}`);
    });
  } catch (error) {
    console.error("Failed to start Bechedaw server:", error);
    process.exit(1);
  }
}

void startServer();
