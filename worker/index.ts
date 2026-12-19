// Dawn's background worker: refreshes market data on a schedule, backs up the
// database nightly, and checks a backup restores once a week.
//
//   npm run worker
//
// or, to skip npm's own process (about 60 MB) while it runs:
//
//   node --import tsx worker/index.ts
//
// It runs at below-normal priority, and so do the Claude CLI runs it starts,
// so it doesn't slow down other work on the machine.
//
// One instance at a time (a lock file in data/). Ctrl+C stops it cleanly.
// It logs one line per job: what ran and how it went, never prices or balances.

import "dotenv/config";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, setPriority } from "node:os";
import path from "node:path";
import { db } from "@/lib/db";
import { env, isDemoDatabase } from "@/lib/env";
import { FakeProvider } from "@/lib/ingest/fake-provider";
import { RobinhoodProvider } from "@/lib/ingest/robinhood-provider";
import type { MarketDataProvider } from "@/lib/ingest/types";
import { backupFolderFor } from "@/lib/backup/backup";
import type { MaintenanceKind } from "@/lib/worker/schedule";
import { maintenanceTick, tick, type Attempt, type AttemptKey } from "@/lib/worker/tick";
import { agentMaintenance } from "@/lib/agent/maintenance";
import { agentConfig } from "@/lib/agent/config";
import { screenTick } from "@/lib/screen/run";

const TICK_MS = 30_000;
const LOCK = path.resolve("data/worker.lock");

function makeProvider(): MarketDataProvider {
  if (env.DAWN_PROVIDER === "fake") {
    // Generated prices must never mix with real ones.
    if (!isDemoDatabase(env.DATABASE_URL)) {
      throw new Error('DAWN_PROVIDER="fake" is only allowed with a demo database (DATABASE_URL containing "demo").');
    }
    return new FakeProvider();
  }
  return new RobinhoodProvider({
    command: env.DAWN_CLAUDE_BIN ? [env.DAWN_CLAUDE_BIN] : undefined,
    model: env.DAWN_BRIDGE_MODEL,
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Takes the single-instance lock, clearing it if the process that held it is gone. */
function lock(): void {
  mkdirSync(path.dirname(LOCK), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(LOCK, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return;
    } catch {
      const pid = Number(readFileSync(LOCK, "utf8"));
      if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) {
        throw new Error(`Another worker is running (pid ${pid}).`);
      }
      rmSync(LOCK, { force: true });
    }
  }
  throw new Error("Couldn't take the worker lock.");
}

function log(message: string) {
  console.log(`${new Date().toISOString()}  ${message}`);
}

/** Lowers this process's priority; child processes started later inherit it. */
function runInBackground(): void {
  try {
    setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Not allowed here: run at normal priority.
  }
}

async function main() {
  const provider = makeProvider();
  lock();
  runInBackground();
  let stopping = false;
  let wake: (() => void) | null = null;
  const stop = () => {
    stopping = true;
    wake?.();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  // Validate agent config even when scheduled model runs are disabled.
  agentConfig();
  const backups = backupFolderFor(env.DATABASE_URL);
  log(`worker started, provider ${provider.name}, backups in ${backups}`);
  const attempts = new Map<AttemptKey, Attempt>();
  const backfilled = new Set<string>();
  let scoreStamp = "";
  const maintenanceAttempts = new Map<MaintenanceKind, number>();
  try {
    while (!stopping) {
      try {
        for (const r of await tick(db, provider, new Date(), attempts, backfilled)) {
          const extra = r.error ? `, ${r.error}` : r.rejected.length ? `, ${r.rejected.length} rejected` : "";
          const cost = typeof r.costUsd === "number" ? ` ($${r.costUsd.toFixed(4)})` : "";
          log(`${r.kind}: ${r.status}, ${r.written} written${extra}${cost}`);
          if (r.alert) log(`ALERT: ${r.alert}`);
        }
        try {
          const screenRun = await screenTick(db, new Date());
          if (screenRun) log("screen: ok, run #" + screenRun.id);
        } catch (error) {
          log("screen failed: " + (error instanceof Error ? error.message : String(error)));
        }
        for (const m of await maintenanceTick(db, backups, new Date(), maintenanceAttempts)) {
          log(`${m.kind}: ${m.status}${m.file ? `, ${m.file}` : ""}${m.detail ? `, ${m.detail}` : ""}`);
        }
        try {
          const research = await agentMaintenance(db, new Date(), scoreStamp, provider);
          scoreStamp = research.stamp;
          if (research.quotes) log(`quotes before research: ${research.quotes.status}, ${research.quotes.written} written${research.quotes.error ? `, ${research.quotes.error}` : ""}`);
          if (research.scored) log("research scores: " + research.scored);
        } catch (error) {
          log("agent research maintenance failed, retrying next tick: " + (error instanceof Error ? error.message : String(error)));
        }
      } catch (err) {
        // A database error shouldn't kill the worker; the next tick tries again.
        log(`tick failed: ${err instanceof Error ? err.message : err}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, TICK_MS);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  } finally {
    rmSync(LOCK, { force: true });
    await db.$disconnect();
    log("worker stopped");
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
