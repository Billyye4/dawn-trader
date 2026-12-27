import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { inject } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";

/**
 * Doesn't wait for the disk to confirm each write, which only matters if the PC
 * loses power. These databases are thrown away, and a "crash" in a test is Dawn
 * stopping halfway, which this changes nothing about.
 */
class QuickSqlite extends PrismaBetterSqlite3 {
  override async connect() {
    const connection = await super.connect();
    await connection.executeScript("PRAGMA synchronous = OFF");
    return connection;
  }
}

/** A fresh, fully migrated database for one test file. Call `close` when done. */
export function testDb(): { db: PrismaClient; file: string; close: () => Promise<void> } {
  const dir = mkdtempSync(path.join(tmpdir(), "dawn-db-"));
  const file = path.join(dir, "test.db");
  copyFileSync(inject("templateDb"), file);
  const db = new PrismaClient({ adapter: new QuickSqlite({ url: `file:${file}` }) });
  return {
    db,
    file,
    close: async () => {
      await db.$disconnect();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
