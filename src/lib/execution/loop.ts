import type { PrismaClient } from "@/generated/prisma/client";
import type { OrderBroker } from "./broker";
import { sellAtLevels, type ExitTimer } from "./exits";
import { sendApproved, type SendOptions, type Tries } from "./send";
import { followOrders } from "./track";

// The order loop. It runs in its own process (worker/orders.ts), for two reasons:
// an agent run in the worker's main loop can take 5 minutes, and a cancel can't
// wait that long; and Prisma gives each process one SQLite connection, where a
// plain write lands inside whatever transaction is open. Two loops sharing one
// could undo each other's writes.

export const ORDER_EVERY_MS = 30_000;

/**
 * One pass: follow what's out there, then sell what has to be sold, then send
 * what's approved. Returns log lines, never symbols or amounts.
 */
export async function orderPass(db: PrismaClient, broker: OrderBroker, options: SendOptions, tries: Tries, timer: ExitTimer): Promise<string[]> {
  const followed = await followOrders(db, broker, options.clock);
  const { exited, followed: stops } = await sellAtLevels(db, broker, options, timer);
  const sent = await sendApproved(db, broker, options, tries);
  return [
    ...[...followed, ...stops].map((f) => `order ${f.orderId}: ${f.status}`),
    ...exited.filter((e) => e.outcome !== "gone" && e.rule !== "duplicate").map((e) => `${e.stop ? "stop" : "sale"} for order ${e.entryId}: ${e.outcome}${e.rule ? ` (${e.rule})` : ""}`),
    ...sent.filter((s) => s.outcome !== "gone").map((s) => `approved order for suggestion ${s.suggestionId}: ${s.outcome}${s.rule ? ` (${s.rule})` : ""}`),
  ];
}

export interface Loop {
  /** Stops after the pass that's running, if any. */
  stop: () => Promise<void>;
}

/** Runs `pass` again and again, never two at once. A pass that throws is logged and tried again. */
export function startLoop(pass: () => Promise<string[]>, log: (line: string) => void, everyMs = ORDER_EVERY_MS): Loop {
  let stopping = false;
  let wake: (() => void) | null = null;
  const done = (async () => {
    while (!stopping) {
      try {
        for (const line of await pass()) log(line);
      } catch (error) {
        log("orders failed, retrying: " + (error instanceof Error ? error.message : String(error)));
      }
      if (stopping) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, everyMs);
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  })();
  return { stop: () => { stopping = true; wake?.(); return done; } };
}
