import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    templateDb: string;
  }
}

// Builds one migrated SQLite file per test run, using the real migrations.
// Each test file copies it (see tests/helpers/db.ts), so tests never touch dawn.db
// and never share state.
export default function setup(project: TestProject) {
  const dir = mkdtempSync(path.join(tmpdir(), "dawn-test-"));
  const file = path.join(dir, "template.db");
  // Prisma on Windows can fail its first existence probe on a missing SQLite file.
  writeFileSync(file, "");
  execFileSync(
    process.execPath,
    [path.resolve("node_modules/prisma/build/index.js"), "migrate", "deploy"],
    { env: { ...process.env, DATABASE_URL: `file:${file.replaceAll("\\", "/")}` }, stdio: "pipe" },
  );
  project.provide("templateDb", file);
  // Retries: on Windows a just-closed SQLite file can stay locked for a moment,
  // which used to leave empty dawn-test-* folders behind.
  return () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
