import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
  execFileSync(
    process.execPath,
    [path.resolve("node_modules/prisma/build/index.js"), "migrate", "deploy"],
    { env: { ...process.env, DATABASE_URL: `file:${file}` }, stdio: "pipe" },
  );
  project.provide("templateDb", file);
  return () => rmSync(dir, { recursive: true, force: true });
}
