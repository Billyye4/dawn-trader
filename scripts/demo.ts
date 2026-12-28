// Demo mode: the dashboard on made-up companies with generated prices.
//
//   npm run demo                 rebuild data/demo.db as of now, then start the app on it
//   npm run demo -- --seed-only  just rebuild the database
//
// The demo database is separate from dawn.db, and every screen shows a
// "Demo data" banner. Its backup goes to data/demo-backups, inside the
// git-ignored data folder, so a demo never touches your real backups.
// Orders you approve in it go to a pretend broker (worker/orders.ts), at any
// time of day.
// The app runs on port 3001 and builds into .next-demo, so it can run next to
// the real app on 3000.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const DEMO_URL = "file:./data/demo.db";
const DEMO_FILE = path.resolve("data/demo.db");
const PORT = "3001";

async function main() {
  // Set before anything reads the environment, so nothing can open dawn.db.
  process.env.DATABASE_URL = DEMO_URL;

  for (const suffix of ["", "-journal", "-wal", "-shm", ".heartbeat"]) rmSync(DEMO_FILE + suffix, { force: true });
  // Create the empty SQLite file before Prisma probes it (needed on Windows).
  mkdirSync(path.dirname(DEMO_FILE), { recursive: true });
  writeFileSync(DEMO_FILE, "");
  execFileSync(process.execPath, [path.resolve("node_modules/prisma/build/index.js"), "migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: DEMO_URL },
    stdio: "pipe",
  });

  const { db } = await import("@/lib/db");
  const { seedDemo } = await import("@/lib/demo/seed");
  const { startOrderProcess } = await import("@/lib/execution/process");
  const { runBackup, runVerify } = await import("@/lib/backup/backup");
  const now = new Date();
  const { bars, snapshots } = await seedDemo(db, now);
  const backups = path.resolve("data/demo-backups");
  rmSync(backups, { recursive: true, force: true });
  await runBackup(db, backups, now);
  await runVerify(db, backups, now);
  await db.$disconnect();
  console.log(`Demo database ready: ${bars} bars, ${snapshots} portfolio snapshots (data/demo.db).`);

  if (process.argv.includes("--seed-only")) return;
  console.log(`Starting the demo at http://127.0.0.1:${PORT}`);
  const demoEnv = { ...process.env, DATABASE_URL: DEMO_URL, DAWN_DEMO: "1" };
  const child = spawn(
    process.execPath,
    [path.resolve("node_modules/next/dist/bin/next"), "dev", "-H", "127.0.0.1", "-p", PORT],
    { env: demoEnv, stdio: "inherit" },
  );
  const orders = startOrderProcess((line) => console.log(line), demoEnv);
  child.on("exit", (code) => void orders.stop().finally(() => process.exit(code ?? 0)));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
