import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { inject } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";

/** A fresh, fully migrated database for one test file. Call `close` when done. */
export function testDb(): { db: PrismaClient; file: string; close: () => Promise<void> } {
  const dir = mkdtempSync(path.join(tmpdir(), "dawn-db-"));
  const file = path.join(dir, "test.db");
  copyFileSync(inject("templateDb"), file);
  const db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });
  return {
    db,
    file,
    close: async () => {
      await db.$disconnect();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
