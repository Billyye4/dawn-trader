// The kill switch from a terminal, for when the dashboard is down.
//
//   npm run kill-switch            show whether it's on
//   npm run kill-switch -- --on    turn it on now
//   npm run kill-switch -- --halt  turn it on and stop selling at a stop or target too
//
// There's no way to turn it off here: that needs your PIN, in Settings.

import type { PrismaClient } from "@/generated/prisma/client";
import { haltEverything, readKillSwitch, SOURCE_TEXT, turnOn } from "@/lib/kill-switch";

export async function main(db: PrismaClient, args: readonly string[], log: (line: string) => void = console.log, now = new Date()): Promise<number> {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--on" && args[0] !== "--halt")) {
    log("Usage: npm run kill-switch [-- --on | -- --halt]. To turn it off, use Settings, with your PIN.");
    return 1;
  }
  if (args[0] === "--on") {
    log((await turnOn(db, "terminal", now)) ? "The kill switch is on. No agent run starts and nothing is bought until you turn it off in Settings. Selling at a stop or target isn't stopped; --halt stops that too." : "The kill switch was already on.");
    return 0;
  }
  if (args[0] === "--halt") {
    log((await haltEverything(db, "terminal", now)) ? "Everything is halted. Nothing is bought or sold until you turn it off in Settings, so stocks Dawn bought aren't protected." : "Everything was already halted.");
    return 0;
  }
  const s = await readKillSwitch(db);
  log(s.on ? `The kill switch is ON. ${s.source ? SOURCE_TEXT[s.source] : ""}${s.exitsHalted ? " Everything is halted: Dawn doesn't sell at a stop or target either." : ""}` : "The kill switch is off.");
  return 0;
}

if (process.argv[1]?.replaceAll("\\", "/").endsWith("scripts/kill-switch.ts")) {
  void (async () => {
    await import("dotenv/config");
    const { db } = await import("@/lib/db");
    try {
      process.exitCode = await main(db, process.argv.slice(2));
    } catch {
      console.error("Couldn't reach Dawn's database, so nothing changed. While the switch can't be read, Dawn treats it as on.");
      process.exitCode = 1;
    } finally {
      await db.$disconnect();
    }
  })();
}
