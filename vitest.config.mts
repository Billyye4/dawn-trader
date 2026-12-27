import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Git tells its hooks which repository they run for through GIT_DIR and similar
// variables. The pre-push hook runs these tests, so in a git worktree a test's
// "throwaway" repository was really this one, and its settings were overwritten
// (2026-12-22). Tests start without those variables.
for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];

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
    // One of those machines was 4 times slower than the others (2026-12-25), and
    // the clearing of the test database before a test ran out of time.
    hookTimeout: process.env.CI ? 30_000 : 10_000,
    // Builds a migrated template database once per run; see tests/helpers/db.ts.
    globalSetup: ["tests/setup/global-setup.ts"],
    // Tests never touch the real database file.
    env: { DATABASE_URL: "file::memory:" },
  },
});
