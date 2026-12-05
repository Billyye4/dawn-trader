// Back up the database by hand, or check a backup restores.
//
//   npm run backup              back up now (once per day; skipped if today's exists)
//   npm run backup -- verify    restore the newest backup into a temp folder and read it back
//   npm run backup -- list      list backups, newest first
//
// The worker does both on its own: a backup each night after 1 AM ET and a
// restore check each week. To actually restore, see ARCHITECTURE.md, "Operations".

import "dotenv/config";
import path from "node:path";
import { backupFolderFor, listBackups, runBackup, runVerify } from "@/lib/backup/backup";
import { db } from "@/lib/db";
import { env } from "@/lib/env";

async function main() {
  const command = process.argv[2] ?? "now";
  const dir = backupFolderFor(env.DATABASE_URL);

  if (command === "list") {
    const files = listBackups(dir);
    console.log(files.length ? files.join("\n") : `No backups yet in ${dir}`);
    return;
  }
  if (command === "verify") {
    const r = await runVerify(db, dir, new Date());
    console.log(`${r.status === "ok" ? "OK" : "FAILED"}${r.file ? ` ${r.file}` : ""}: ${r.detail}`);
    if (r.status !== "ok") process.exitCode = 1;
    return;
  }
  if (command !== "now") {
    console.log("Usage: npm run backup [-- verify|list]");
    process.exitCode = 1;
    return;
  }
  const r = await runBackup(db, dir, new Date());
  if (r.status === "failed") {
    console.log(`Backup failed: ${r.detail}`);
    process.exitCode = 1;
  } else {
    const where = r.file ? path.join(dir, path.basename(r.file)) : dir;
    console.log(r.status === "skipped" ? `Today's backup already exists: ${where}` : `Backed up to ${where}`);
    if (r.detail) console.log(r.detail);
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
