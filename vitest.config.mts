import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    include: ["tests/**/*.test.ts", "src/**/*.test.ts"],
    environment: "node",
    // Builds a migrated template database once per run; see tests/helpers/db.ts.
    globalSetup: ["tests/setup/global-setup.ts"],
    // Tests never touch the real database file.
    env: { DATABASE_URL: "file::memory:" },
  },
});
