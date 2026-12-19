import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    include: ["tests/**/*.test.ts", "src/**/*.test.ts"],
    environment: "node",
    // CI's machines run these tests about 2 to 3 times slower than a desktop,
    // so CI gets 3 times the limit: a test that passes here passes there.
    // A test that starts processes or writes thousands of rows sets its own
    // limit (see tests/dashboard.test.ts), never by raising this one.
    testTimeout: process.env.CI ? 15_000 : 5_000,
    // Builds a migrated template database once per run; see tests/helpers/db.ts.
    globalSetup: ["tests/setup/global-setup.ts"],
    // Tests never touch the real database file.
    env: { DATABASE_URL: "file::memory:" },
  },
});
