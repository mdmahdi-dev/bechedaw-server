// Runs before every test file (see vitest.config.ts `setupFiles`).
//
// `src/config/database.ts` validates its environment at module load, so the
// tests need *some* value present even though no connection is ever opened
// (MongoClient only connects lazily). `??=` preserves real shell values.
// GEMINI_API_KEY is deliberately left unset by default: several tests assert
// the 503 "not configured" path and must never hit the network.
process.env.MONGODB_URI ??= "mongodb://127.0.0.1:27017/bechedaw-test";
process.env.DB_NAME ??= "bechedaw-test";
