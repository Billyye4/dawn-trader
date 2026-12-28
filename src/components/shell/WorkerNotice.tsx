import { connection } from "next/server";
import { env, isDemoDatabase } from "@/lib/env";
import { heartbeatFileFor, readHeartbeat, workerState } from "@/lib/worker/heartbeat";
import { WorkerNoticeView } from "./WorkerNoticeView";

// Says on every page that the worker is off or stuck. It reads one small file.
// The header refreshes every page each minute (KillSwitchButton), so this
// clears by itself once the worker reports again.

export async function WorkerNotice() {
  await connection();
  const beat = readHeartbeat(heartbeatFileFor(env.DATABASE_URL));
  // The demo has no worker.
  if (!beat && isDemoDatabase(env.DATABASE_URL)) return null;
  const now = new Date();
  return <WorkerNoticeView worker={workerState(beat, now)} now={now} />;
}
