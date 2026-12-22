// Fetch 5 years of daily bars for the research list (src/lib/research/universe.ts)
// and SPY, the benchmark. Run once before `npm run research` or
// `npm run research:design`.
//
//   npm run research:fetch
//
// It reads Robinhood through the Claude CLI: 10 symbols per run, 16 runs
// from nothing. Symbols that already have the full history are skipped, so a
// rerun only fetches what's missing. These runs are recorded as "research
// history", never as the worker's daily bars, and the symbols stay off the
// watchlist: the screener, agent, Markets and the worker never use them.
// It prints what ran and how it went, never prices.

import "dotenv/config";
import { db } from "@/lib/db";
import { makeProvider } from "@/lib/ingest/make-provider";
import { fetchResearchHistory, needsHistory } from "@/lib/research/fetch";
import { BENCHMARK, UNIVERSE_V2, UNIVERSE_V2_VERSION } from "@/lib/research/universe";

async function main() {
  const provider = makeProvider();
  const now = new Date();
  const wanted = [...UNIVERSE_V2, BENCHMARK];
  const missing = await needsHistory(db, wanted, now);
  console.log(`${UNIVERSE_V2_VERSION}: ${wanted.length} symbols, ${wanted.length - missing.length} already have 5 years, ${missing.length} to fetch.`);
  if (missing.length === 0) return;

  let total = 0;
  console.log("Each line prints when its run finishes, about 10 to 30 seconds each.");
  await fetchResearchHistory(db, provider, now, missing, (c) => {
    const label = `${c.symbols[0]}..${c.symbols.at(-1)} (${c.symbols.length})`;
    if (c.skipped || !c.result) {
      console.log(`${label}: skipped, Robinhood isn't connected`);
      process.exitCode = 1;
      return;
    }
    const r = c.result;
    total += r.costUsd ?? 0;
    const extra = r.error ? `, ${r.error}` : r.rejected.length ? `, ${r.rejected.length} rejected` : "";
    const cost = typeof r.costUsd === "number" ? ` ($${r.costUsd.toFixed(4)})` : "";
    console.log(`${label}: ${r.status}, ${r.written} bars written${extra}${cost}`);
    if (r.status === "failed") process.exitCode = 1;
  });
  console.log(`Total: $${total.toFixed(4)}. Next: npm run research:design`);
  const still = await needsHistory(db, wanted, now);
  if (still.length) console.log(`Still without full history (recent listings are expected here): ${still.join(", ")}`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
