// The order process: sends approved orders, sells at a stop or target, and
// follows both, every 30 seconds (src/lib/execution/). The worker and the demo start it; don't run it by hand.
//
// Only a demo database has a broker, and it's a pretend one. On any other
// database this stops at once, having done nothing.

import "dotenv/config";
import { approvalCeilings } from "@/lib/approvals/check";
import { db } from "@/lib/db";
import { demoBehaviour } from "@/lib/demo/agent-seed";
import { demoMarket } from "@/lib/demo/market";
import { env } from "@/lib/env";
import type { ExitTimer } from "@/lib/execution/exits";
import { orderPass, startLoop } from "@/lib/execution/loop";
import { makeOrderBroker } from "@/lib/execution/make-broker";
import type { Tries } from "@/lib/execution/send";

/** Faster than the real 30 seconds, so the demo shows something soon. */
const DEMO_EVERY_MS = 5_000;
/** Faster than the real 15 minutes, because the demo's prices reach their levels in a minute or two. */
const DEMO_HELD_EVERY_MS = 60_000;

const log = (line: string) => console.log(`${new Date().toISOString()}  ${line}`);

// The worker passes these lines on. If it's gone, a line it can't take must not end a pass halfway.
for (const out of [process.stdout, process.stderr]) out.on("error", () => {});

async function main() {
  const broker = makeOrderBroker(db, env, await demoBehaviour(db, env));
  if (!broker) {
    log("orders: this database has no broker, so nothing can be sent");
    await db.$disconnect();
    return;
  }
  log(`orders: started, broker ${broker.name}`);
  const tries: Tries = new Map();
  const timer: ExitTimer = { at: null };
  // Every database that gets this far is a demo, which ignores market hours.
  const options = { clock: () => new Date(), ceilings: approvalCeilings(env), anyTime: true, heldEveryMs: DEMO_HELD_EVERY_MS };
  const move = demoMarket(db, env, new Date(), (symbol, ratio) => broker.split(symbol, ratio));
  const loop = startLoop(async () => {
    await move(new Date());
    return orderPass(db, broker, options, tries, timer);
  }, log, DEMO_EVERY_MS);
  const stop = async () => {
    await loop.stop();
    await db.$disconnect();
    log("orders: stopped");
    process.exit(0);
  };
  // The parent asked, or it's gone.
  process.once("disconnect", () => void stop());
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void stop());
  // The parent may have gone before this was listening.
  if (process.send && !process.connected) void stop();
}

main().catch((error) => {
  console.error("orders: " + (error instanceof Error ? error.message : String(error)));
  process.exit(1);
});
