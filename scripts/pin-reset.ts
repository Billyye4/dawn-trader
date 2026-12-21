// Clear the PIN when you've forgotten it. It runs only from a terminal on
// this computer, so someone using the dashboard can't reset it.
//
//   npm run pin:reset -- --yes
//
// Afterwards, set a new PIN in Settings. Raising a risk limit needs a PIN
// again from then on; the reset is recorded as a security event.

import type { PrismaClient } from "@/generated/prisma/client";
import { resetPin } from "@/lib/security/pin";

export async function main(db: PrismaClient, args: readonly string[], log: (line: string) => void = console.log): Promise<number> {
  if (!args.includes("--yes")) {
    log("This clears Dawn's PIN. Set a new one in Settings afterwards.");
    log("To go ahead, run: npm run pin:reset -- --yes");
    return 1;
  }
  const cleared = await resetPin(db, new Date());
  log(cleared ? "PIN cleared. Set a new one in Settings > Risk limits." : "No PIN was set, so there was nothing to clear.");
  return 0;
}

if (process.argv[1]?.replaceAll("\\", "/").endsWith("scripts/pin-reset.ts")) {
  void (async () => {
    await import("dotenv/config");
    const { db } = await import("@/lib/db");
    process.exitCode = await main(db, process.argv.slice(2)).finally(() => db.$disconnect());
  })();
}
