import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Runs before any test file is imported so `src/config/database.ts`
    // (which validates its env at module load) can be imported in tests.
    // `??=` keeps any real values already present in the shell.
    setupFiles: ["tests/setup-env.ts"],
  },
});
