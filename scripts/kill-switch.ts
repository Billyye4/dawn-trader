// The kill switch from a terminal, for when the dashboard is down.
//
//   npm run kill-switch            show whether it's on
//   npm run kill-switch -- --on    turn it on now
//
// There's no way to turn it off here: that needs your PIN, in Settings.

import type { PrismaClient } from "@/generated/prisma/client";
import { readKillSwitch, SOURCE_TEXT, turnOn } from "@/lib/kill-switch";

export async function main(db: PrismaClient, args: readonly string[], log: (line: string) => void = console.log, now = new Date()): Promise<number> {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--on")) {
    log("Usage: npm run kill-switch [-- --on]. To turn it off, use Settings, with your PIN.");
    return 1;
  }
  if (args[0] === "--on") {
    log((await turnOn(db, "terminal", now)) ? "The kill switch is on. No agent run starts and no order is sent until you turn it off in Settings." : "The kill switch was already on.");
    return 0;
  }
  const s = await readKillSwitch(db);
  log(s.on ? `The kill switch is ON. ${s.source ? SOURCE_TEXT[s.source] : ""}` : "The kill switch is off.");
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
