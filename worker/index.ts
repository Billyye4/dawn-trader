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
// Every minute it rewrites a heartbeat file next to the database, which Today
// reads to show whether it's running, stopped or stuck.
// It logs one line per job: what ran and how it went, never prices or balances.

import "dotenv/config";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, setPriority } from "node:os";
import path from "node:path";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { makeProvider } from "@/lib/ingest/make-provider";
import { deliverAlerts } from "@/lib/alerts/deliver";
import { senderFor } from "@/lib/alerts/toast";
import { approvalCeilings } from "@/lib/approvals/check";
import { backupFolderFor } from "@/lib/backup/backup";
import { canSendOrders } from "@/lib/execution/make-broker";
import { startOrderProcess } from "@/lib/execution/process";
import { stopOnUnknownOrders } from "@/lib/kill-switch";
import type { MaintenanceKind } from "@/lib/worker/schedule";
import { maintenanceTick, tick, type Attempt, type AttemptKey } from "@/lib/worker/tick";
import { agentMaintenance } from "@/lib/agent/maintenance";
import { agentConfig } from "@/lib/agent/config";
import { screenTick } from "@/lib/screen/run";
import { HEARTBEAT_EVERY_MS, heartbeatFileFor, lastBeat, writeHeartbeat, type Heartbeat } from "@/lib/worker/heartbeat";

const TICK_MS = 30_000;
const LOCK = path.resolve("data/worker.lock");
/** Creating this file asks a running worker to stop cleanly within one tick (npm run worker:task -- -Stop). */
const STOP = path.resolve("data/worker.stop");

/** Not a failure: the worker is already up, so a scheduled start has nothing to do. */
class AlreadyRunning extends Error {}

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
        throw new AlreadyRunning(`Another worker is running (pid ${pid}).`);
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
  rmSync(STOP, { force: true }); // an old request isn't for this run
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

  // The heartbeat beats on its own timer, so a long tick still shows as alive,
  // and records when the current tick began, so a stuck one shows too.
  const heartbeatFile = heartbeatFileFor(env.DATABASE_URL);
  const beat: Heartbeat = { pid: process.pid, startedAt: new Date().toISOString(), at: "", tickStartedAt: null, stoppedAt: null };
  const pulse = () => {
    if (!heartbeatFile) return;
    try {
      writeHeartbeat(heartbeatFile, { ...beat, at: new Date().toISOString() });
    } catch (error) {
      log("heartbeat failed: " + (error instanceof Error ? error.message : String(error)));
    }
  };
  pulse();
  const heartbeat = setInterval(pulse, HEARTBEAT_EVERY_MS);
  const attempts = new Map<AttemptKey, Attempt>();
  const backfilled = new Set<string>();
  let scoreStamp = "";
  const sendAlert = senderFor(env.DATABASE_URL);
  const maintenanceAttempts = new Map<MaintenanceKind, number>();
  let orders: ReturnType<typeof startOrderProcess> | null = null;
  let asked = false;
  try {
    // Only a demo database has a broker, so on yours this process never starts.
    if (canSendOrders(env)) orders = startOrderProcess(log);
    while (!stopping) {
      if (existsSync(STOP)) {
        rmSync(STOP, { force: true });
        log("stop requested");
        break;
      }
      beat.tickStartedAt = new Date().toISOString();
      try {
        for (const r of await tick(db, provider, new Date(), attempts, backfilled)) {
          const extra = r.error ? `, ${r.error}` : r.rejected.length ? `, ${r.rejected.length} rejected` : "";
          const cost = typeof r.costUsd === "number" ? ` ($${r.costUsd.toFixed(4)})` : "";
          log(`${r.kind}: ${r.status}, ${r.written} written${extra}${cost}`);
          if (r.alert) log(`ALERT: ${r.alert}`);
        }
        // Already done as orders are saved; this repairs a stop between the two.
        try {
          if (await stopOnUnknownOrders(db, new Date())) log("ALERT: kill switch turned on, because of an order Dawn didn't place");
        } catch (error) {
          log("kill switch check failed, retrying next tick: " + (error instanceof Error ? error.message : String(error)));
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
      // Last, and on its own, so a failed tick still alerts and a failed alert can't stop the worker.
      try {
        for (const a of await deliverAlerts(db, new Date(), sendAlert, approvalCeilings(env))) log(`alert ${a.kind}: ${a.shown ? "shown" : a.error}`);
      } catch (error) {
        log("alerts failed, retrying next tick: " + (error instanceof Error ? error.message : String(error)));
      }
      beat.tickStartedAt = null;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, TICK_MS);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    asked = true;
  } finally {
    await orders?.stop();
    clearInterval(heartbeat);
    Object.assign(beat, lastBeat(asked, new Date()));
    pulse();
    rmSync(LOCK, { force: true });
    await db.$disconnect();
    log("worker stopped");
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  // A second copy (say, started at login while one already runs) isn't a
  // crash, so it exits 0 and Task Scheduler doesn't keep retrying it.
  process.exitCode = err instanceof AlreadyRunning ? 0 : 1;
});
