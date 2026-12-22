// Earnings results (did a company's profit beat what analysts expected?), for
// reading on the Screener. Nothing else in Dawn uses them.
//
//   npm run earnings -- --backfill   the watchlist's reports from the last 4 months
//   npm run earnings -- --check      how far back Robinhood's calendar goes
//
// The worker keeps new results by itself each weekday morning. Run --backfill
// once after setting up, and again after adding a symbol. Both read Robinhood
// through the Claude CLI and are safe while the worker is running. They print
// what ran and how it went, never results.

import "dotenv/config";
import { db } from "@/lib/db";
import { backfillEarnings, checkEarningsHistory } from "@/lib/earnings-history";
import { formatCheckRow, formatWindow, USAGE } from "@/lib/earnings-text";
import { makeProvider } from "@/lib/ingest/make-provider";
import { LEARN_V2 } from "@/lib/research/universe";

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !["--backfill", "--check"].includes(args[0])) {
    console.log(USAGE);
    process.exitCode = 1;
    return;
  }
  const provider = makeProvider();
  const now = new Date();
  console.log("Each line prints when its request finishes, about 5 to 30 seconds each.");
  if (args[0] === "--backfill") {
    const results = await backfillEarnings(db, provider, now, (r) => console.log(formatWindow(r)));
    if (results.length === 0) console.log("The watchlist is empty, so there's nothing to fetch.");
    if (results.some((r) => r.result === null || r.result.status === "failed")) process.exitCode = 1;
    return;
  }
  const rows = await checkEarningsHistory(db, provider, now, LEARN_V2, (r) => console.log(formatCheckRow(r)));
  if (rows.some((r) => r.error)) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
