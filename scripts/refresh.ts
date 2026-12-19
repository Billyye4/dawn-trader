// Refresh quotes and the portfolio once, now, whatever the worker's schedule says.
//
//   npm run refresh
//
// One Claude CLI run, the same as the worker's combined refresh (about $0.002).
// The portfolio read also brings the account's orders and Robinhood's trade
// approvals setting, so this runs the unknown-order check too: any order Dawn
// didn't place prints an ALERT line and shows on Today. Useful on weekends,
// when the worker doesn't refresh (Friday 8 PM to Sunday 8 PM ET).
//
// Safe to run while the worker is running. Like the worker, it prints what ran
// and how it went, never prices or balances.

import "dotenv/config";
import { db } from "@/lib/db";
import { makeProvider } from "@/lib/ingest/make-provider";
import { refreshNow } from "@/lib/worker/tick";

async function main() {
  const provider = makeProvider();
  const results = await refreshNow(db, provider, new Date());
  for (const r of results) {
    const extra = r.error ? `, ${r.error}` : r.rejected.length ? `, ${r.rejected.length} rejected` : "";
    const cost = typeof r.costUsd === "number" ? ` ($${r.costUsd.toFixed(4)})` : "";
    console.log(`${r.kind}: ${r.status}, ${r.written} written${extra}${cost}`);
    if (r.alert) console.log(`ALERT: ${r.alert}`);
  }
  if (results.length === 1) console.log("portfolio: skipped, Robinhood isn't connected");
  if (results.some((r) => r.status === "failed") || results.length === 1) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
