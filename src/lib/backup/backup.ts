import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "@/generated/prisma/client";
import { etParts } from "@/lib/worker/schedule";

// Nightly copies of the database, copies you make by hand (before a migration,
// say), both kept outside the repository, and a weekly check that the newest
// copy really restores. The copies hold your whole
// trading history: keep the folder on an encrypted disk (see ARCHITECTURE.md).

export const KEEP = 30;
/** Copies made by hand are counted apart, so they never push out a nightly one. */
export const KEEP_MANUAL = 10;
export const MANUAL_PREFIX = "dawn-manual-";
const NIGHTLY = /^dawn-(\d{4}-\d{2}-\d{2})\.db$/;
const MANUAL = /^dawn-manual-(\d{4}-\d{2}-\d{2}-\d{6})\.db$/;

/** DAWN_BACKUP_DIR, or a Dawn folder in your home directory. Never inside the repo. */
export function backupDir(env: Record<string, string | undefined> = process.env): string {
  return path.resolve(env.DAWN_BACKUP_DIR || path.join(homedir(), "Dawn", "backups"));
}

/**
 * The backup folder for one database: a subfolder named after its file, so
 * dawn.db and a demo database never share backups.
 */
export function backupFolderFor(databaseUrl: string, env: Record<string, string | undefined> = process.env): string {
  const name = path.parse(databaseUrl.replace(/^file:/, "")).name.replace(/[^A-Za-z0-9_-]/g, "") || "dawn";
  return path.join(backupDir(env), name);
}

/** One backup per ET calendar day: dawn-2026-12-04.db. */
export function backupName(now: Date): string {
  return `dawn-${etParts(now).date}.db`;
}

/** A backup made by hand, named to the second in ET: dawn-manual-2026-12-04-163105.db. */
export function manualBackupName(now: Date): string {
  const { date, minutes } = etParts(now);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${MANUAL_PREFIX}${date}-${two(Math.floor(minutes / 60))}${two(minutes % 60)}${two(now.getUTCSeconds())}.db`;
}

const madeAt = (name: string): string | null => (NIGHTLY.exec(name) ?? MANUAL.exec(name))?.[1] ?? null;

/**
 * Backup files in the folder, newest first. A nightly copy has no time in its
 * name, so it counts as the oldest of its day. Other files are never touched.
 */
export function listBackups(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .flatMap((name) => { const at = madeAt(name); return at ? [{ name, at }] : []; })
    .sort((a, b) => (a.at < b.at ? 1 : -1))
    .map((f) => f.name);
}

export interface BackupResult {
  file: string;
  skipped: boolean;
  pruned: string[];
}

/**
 * Copies the database with VACUUM INTO, which gives a consistent snapshot even
 * while the worker writes. The copy is made under a temporary name and renamed
 * when complete, so a half-written file never counts as a backup. If today's
 * nightly backup already exists, nothing is copied. A manual backup is always
 * copied, to a file of its own.
 */
export async function backupDatabase(db: PrismaClient, dir: string, now: Date, manual = false): Promise<BackupResult> {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, manual ? manualBackupName(now) : backupName(now));
  if (existsSync(file)) {
    // Renaming over it would replace a backup, and skipping would claim a fresh one.
    if (manual) throw new Error(`${path.basename(file)} already exists. Run it again.`);
    return { file, skipped: true, pruned: [] };
  }

  const partial = `${file}.partial`;
  rmSync(partial, { force: true });
  // The file name is a bound parameter, not pasted into the SQL.
  await db.$executeRawUnsafe("VACUUM INTO ?", partial);
  renameSync(partial, file);
  return { file, skipped: false, pruned: pruneBackups(dir) };
}

/** Deletes all but the newest nightly and the newest manual backups; returns the names removed. */
export function pruneBackups(dir: string, keep = KEEP, keepManual = KEEP_MANUAL): string[] {
  const all = listBackups(dir);
  const old = [...all.filter((f) => NIGHTLY.test(f)).slice(keep), ...all.filter((f) => MANUAL.test(f)).slice(keepManual)];
  for (const name of old) rmSync(path.join(dir, name), { force: true });
  return old;
}

export interface VerifyResult {
  ok: boolean;
  detail: string;
}

/**
 * Restores a backup into a temporary folder and reads it back: SQLite's
 * integrity check, the same migrations as the live database, and row counts.
 * The backup file itself is never opened, so the check can't change it.
 * The audit hash-chain check joins this once the audit tables exist (phase 5).
 */
export async function verifyBackup(file: string, live: PrismaClient): Promise<VerifyResult> {
  const dir = mkdtempSync(path.join(tmpdir(), "dawn-restore-"));
  const copy = path.join(dir, "restored.db");
  copyFileSync(file, copy);
  const restored = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${copy}` }) });
  try {
    const integrity = await restored.$queryRawUnsafe<{ integrity_check: string }[]>("PRAGMA integrity_check");
    const problems = integrity.map((r) => r.integrity_check).filter((m) => m !== "ok");
    if (problems.length > 0) return { ok: false, detail: `integrity check: ${problems.slice(0, 3).join("; ")}` };

    const migrations = async (c: PrismaClient) =>
      (
        await c.$queryRawUnsafe<{ migration_name: string }[]>(
          "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name",
        )
      ).map((r) => r.migration_name);
    const [have, want] = [await migrations(restored), await migrations(live)];
    const missing = want.filter((m) => !have.includes(m));
    // A backup older than the newest migration is still a valid restore point.
    const newerThanLive = have.filter((m) => !want.includes(m));
    if (newerThanLive.length > 0) {
      return { ok: false, detail: `has migrations this database doesn't: ${newerThanLive.join(", ")}` };
    }

    const [symbols, bars, snapshots] = await Promise.all([
      restored.symbol.count(),
      restored.bar.count(),
      restored.portfolioSnapshot.count(),
    ]);
    const behind = missing.length ? `; ${missing.length} migration(s) behind the live database` : "";
    return { ok: true, detail: `restored and read back: ${symbols} symbols, ${bars} bars, ${snapshots} snapshots${behind}` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message.slice(0, 300) : String(err) };
  } finally {
    await restored.$disconnect();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs a backup and records it in MaintenanceRun. Never throws. */
export async function runBackup(db: PrismaClient, dir: string, now: Date, manual = false) {
  const run = await db.maintenanceRun.create({ data: { kind: "backup", startedAt: now, status: "running" } });
  try {
    const r = await backupDatabase(db, dir, now, manual);
    const detail = r.pruned.length ? `removed ${r.pruned.length} old backup(s)` : null;
    const status = r.skipped ? "skipped" : "ok";
    await db.maintenanceRun.update({
      where: { id: run.id },
      data: { finishedAt: new Date(), status, file: path.basename(r.file), detail },
    });
    return { status, file: r.file, detail };
  } catch (err) {
    const detail = err instanceof Error ? err.message.slice(0, 300) : String(err);
    await db.maintenanceRun.update({ where: { id: run.id }, data: { finishedAt: new Date(), status: "failed", detail } });
    return { status: "failed" as const, file: null, detail };
  }
}

/** Checks the newest backup and records it in MaintenanceRun. Never throws. */
export async function runVerify(db: PrismaClient, dir: string, now: Date) {
  const run = await db.maintenanceRun.create({ data: { kind: "verify", startedAt: now, status: "running" } });
  const newest = listBackups(dir)[0];
  const result = newest
    ? await verifyBackup(path.join(dir, newest), db)
    : { ok: false, detail: "no backup to check" };
  const status = result.ok ? "ok" : "failed";
  await db.maintenanceRun.update({
    where: { id: run.id },
    data: { finishedAt: new Date(), status, file: newest ?? null, detail: result.detail },
  });
  return { status, file: newest ?? null, detail: result.detail };
}
