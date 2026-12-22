// Fetch the learn group's past earnings results for the earnings-v1 test
// (docs/research/earnings-v1-design.md). Run once, only after that note is
// merged: the note has to be public before the data is seen.
//
//   npm run research:earnings-fetch
//
// It reads Robinhood through the Claude CLI: one request per 31 days, 59 from
// nothing. Safe to stop and rerun: it asks only for what's missing. Results go
// to their own tables, which the Screener, the agent and the checklist never
// read. It prints what ran and how it went, never results.

import "dotenv/config";
import { db } from "@/lib/db";
import { formatWindow } from "@/lib/earnings-text";
import { makeProvider } from "@/lib/ingest/make-provider";
import { fetchResearchEarnings, windowsToFetch } from "@/lib/research/earnings-fetch";

async function main() {
  const provider = makeProvider();
  const missing = await windowsToFetch(db);
  if (missing.length === 0) {
    console.log("Every window is already stored. Next: npm run research:earnings");
    return;
  }
  console.log(`${missing.length} windows to fetch. Each line prints when its request finishes, about 5 to 30 seconds each.`);
  let total = 0;
  await fetchResearchEarnings(db, provider, () => new Date(), (w) => {
    total += w.result?.costUsd ?? 0;
    console.log(formatWindow(w));
  });
  const left = await windowsToFetch(db);
  console.log(`Total: $${total.toFixed(4)}. ${left.length ? `${left.length} windows still missing: run this again.` : "Next: npm run research:earnings"}`);
  if (left.length) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
