// The worker's heartbeat: a small file next to the database that the worker
// rewrites every minute, so Dawn's pages can tell whether it's running, stopped or
// stuck. It sits beside the database (dawn.db.heartbeat), not in the repo,
// so a demo database never shows the real worker's state.
//
// It holds times and a process id only, never prices or balances.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

export const HEARTBEAT_EVERY_MS = 60_000;
/** No heartbeat for this long means the worker isn't running. */
export const STALE_AFTER_MS = 3 * 60_000;
/** One tick running this long means it's stuck. Research runs and backfills take a few minutes. */
export const STUCK_AFTER_MS = 30 * 60_000;
// scripts/worker-check.ps1 uses the same two limits; a test keeps them the same.

/** npm.cmd, because PowerShell blocks plain npm on many PCs. */
export const WORKER_START = "npm.cmd run worker:task -- -Start";
export const WORKER_STOP = "npm.cmd run worker:task -- -Stop";

const heartbeatSchema = z.object({
  pid: z.number().int().positive(),
  startedAt: z.iso.datetime(),
  at: z.iso.datetime(),
  /** When the tick now running began; null between ticks. */
  tickStartedAt: z.iso.datetime().nullable(),
  /** Set when the worker stopped cleanly (Ctrl+C or a stop signal). */
  stoppedAt: z.iso.datetime().nullable().default(null),
});
export type Heartbeat = z.infer<typeof heartbeatSchema>;

/** The heartbeat file for a SQLite DATABASE_URL, or null for an in-memory or non-file database. */
export function heartbeatFileFor(databaseUrl: string): string | null {
  if (!databaseUrl.startsWith("file:")) return null;
  const file = databaseUrl.slice("file:".length).split("?")[0];
  if (!file || file.startsWith(":memory:")) return null;
  return `${path.resolve(file)}.heartbeat`;
}

/** Writes the heartbeat atomically, so a reader never sees half a file. */
export function writeHeartbeat(file: string, beat: Heartbeat): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(beat));
  renameSync(tmp, file);
}

/**
 * What a worker's last heartbeat adds. Only a stop someone asked for counts as
 * stopped: an error that ended it must not look like your choice, or nothing starts it again.
 */
export function lastBeat(asked: boolean, now: Date): Pick<Heartbeat, "tickStartedAt" | "stoppedAt"> {
  return { tickStartedAt: null, stoppedAt: asked ? now.toISOString() : null };
}

/** The last heartbeat, or null if there's none or it can't be read. */
export function readHeartbeat(file: string | null): Heartbeat | null {
  if (!file || !existsSync(file)) return null;
  try {
    const parsed = heartbeatSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export type WorkerState =
  | { state: "never" }
  | { state: "running"; since: Date; at: Date }
  /** It stopped cleanly: someone stopped it. */
  | { state: "stopped"; at: Date }
  /** No heartbeat for a while, and it didn't stop cleanly: it crashed, or the PC slept or shut down. */
  | { state: "gone"; at: Date }
  /** Still beating, but one tick has run far too long. */
  | { state: "stuck"; at: Date; tickStartedAt: Date };

export function workerState(beat: Heartbeat | null, now: Date): WorkerState {
  if (!beat) return { state: "never" };
  const at = new Date(beat.at);
  if (beat.stoppedAt) return { state: "stopped", at: new Date(beat.stoppedAt) };
  if (now.getTime() - at.getTime() > STALE_AFTER_MS) return { state: "gone", at };
  if (beat.tickStartedAt && now.getTime() - new Date(beat.tickStartedAt).getTime() > STUCK_AFTER_MS) {
    return { state: "stuck", at, tickStartedAt: new Date(beat.tickStartedAt) };
  }
  return { state: "running", since: new Date(beat.startedAt), at };
}

const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));

/** Today's "Worker" health line. */
export function workerCheck(w: WorkerState, now: Date): { name: string; at: Date | null; ok: boolean; text: string } {
  const name = "Worker";
  switch (w.state) {
    case "never":
      return { name, at: null, ok: false, text: `It hasn't run against this database. Start it with ${WORKER_START}.` };
    case "running":
      return { name, at: w.at, ok: true, text: "Running." };
    case "stopped":
      return { name, at: w.at, ok: false, text: `Stopped. Nothing refreshes until you start it again with ${WORKER_START}.` };
    case "gone":
      return { name, at: w.at, ok: false, text: `Stopped responding without being stopped: it may have crashed, or the PC slept or restarted. Start it again with ${WORKER_START}.` };
    case "stuck":
      return { name, at: w.at, ok: false, text: `One job has been running for ${minutes(now.getTime() - w.tickStartedAt.getTime())} minutes. Check the worker's log.` };
  }
}
