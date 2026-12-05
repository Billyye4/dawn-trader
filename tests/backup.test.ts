import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  backupDatabase,
  backupDir,
  backupName,
  listBackups,
  pruneBackups,
  runBackup,
  runVerify,
  verifyBackup,
} from "@/lib/backup/backup";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

let dir: string;
beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "dawn-backup-test-"));
  await db.maintenanceRun.deleteMany();
  await db.symbol.deleteMany();
  await db.symbol.create({ data: { symbol: "SPY" } });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const NOW = new Date("2026-12-05T06:30:00Z"); // 1:30 AM ET, Dec 5

describe("backups", () => {
  it("names backups by the ET date and keeps them out of the repo by default", () => {
    expect(backupName(new Date("2026-12-05T03:00:00Z"))).toBe("dawn-2026-12-04.db"); // 10 PM ET on the 4th
    expect(backupDir({}).startsWith(path.resolve("."))).toBe(false);
    expect(backupDir({ DAWN_BACKUP_DIR: dir })).toBe(path.resolve(dir));
  });

  it("copies the database once per day", async () => {
    const first = await backupDatabase(db, dir, NOW);
    expect(first.skipped).toBe(false);
    expect(readdirSync(dir)).toEqual(["dawn-2026-12-05.db"]);
    expect((await backupDatabase(db, dir, NOW)).skipped).toBe(true);
  });

  it("keeps the newest 30 and leaves other files alone", () => {
    for (let d = 1; d <= 33; d++) writeFileSync(path.join(dir, `dawn-2026-11-${String(d).padStart(2, "0")}.db`), "");
    writeFileSync(path.join(dir, "notes.txt"), "mine");
    const removed = pruneBackups(dir, 30);
    expect(removed.sort()).toEqual(["dawn-2026-11-01.db", "dawn-2026-11-02.db", "dawn-2026-11-03.db"]);
    expect(listBackups(dir)).toHaveLength(30);
    expect(existsSync(path.join(dir, "notes.txt"))).toBe(true);
  });

  it("restores a backup and reads it back", async () => {
    const { file } = await backupDatabase(db, dir, NOW);
    const result = await verifyBackup(file, db);
    expect(result).toEqual({ ok: true, detail: "restored and read back: 1 symbols, 0 bars, 0 snapshots" });
  });

  it("fails the check for a damaged backup", async () => {
    const file = path.join(dir, "dawn-2026-12-05.db");
    writeFileSync(file, "this is not a database");
    expect((await verifyBackup(file, db)).ok).toBe(false);
  });

  it("records backups and checks for the health panel", async () => {
    expect(await runVerify(db, dir, NOW)).toMatchObject({ status: "failed", detail: "no backup to check" });
    expect(await runBackup(db, dir, NOW)).toMatchObject({ status: "ok" });
    expect(await runBackup(db, dir, NOW)).toMatchObject({ status: "skipped" });
    expect(await runVerify(db, dir, NOW)).toMatchObject({ status: "ok", file: "dawn-2026-12-05.db" });
    const runs = await db.maintenanceRun.findMany({ orderBy: { id: "asc" } });
    expect(runs.map((r) => `${r.kind}:${r.status}`)).toEqual(["verify:failed", "backup:ok", "backup:skipped", "verify:ok"]);
  });
});

describe("backup folders and the worker", () => {
  it("gives each database its own folder", async () => {
    const { backupFolderFor } = await import("@/lib/backup/backup");
    const env = { DAWN_BACKUP_DIR: dir };
    expect(backupFolderFor("file:./dawn.db", env)).toBe(path.join(path.resolve(dir), "dawn"));
    expect(backupFolderFor("file:./data/demo.db", env)).toBe(path.join(path.resolve(dir), "demo"));
  });

  it("backs up and checks on the first tick, then waits", async () => {
    const { maintenanceTick } = await import("@/lib/worker/tick");
    const attempts = new Map();
    const first = await maintenanceTick(db, dir, NOW, attempts);
    expect(first.map((m) => [m.kind, m.status])).toEqual([
      ["backup", "ok"],
      ["verify", "ok"],
    ]);
    expect(await maintenanceTick(db, dir, new Date(NOW.getTime() + 10 * 60_000), new Map())).toEqual([]);
  });

  it("retries a failed restore check the next day, not the next week", async () => {
    const { maintenanceTick } = await import("@/lib/worker/tick");
    await runBackup(db, dir, NOW);
    await db.maintenanceRun.create({ data: { kind: "verify", startedAt: NOW, finishedAt: NOW, status: "failed" } });
    const later = (hours: number) => new Date(NOW.getTime() + hours * 3600_000);
    expect((await maintenanceTick(db, dir, later(12), new Map())).map((m) => m.kind)).toEqual([]);
    expect((await maintenanceTick(db, dir, later(24), new Map())).map((m) => m.kind)).toContain("verify");
  });
});
