// Run the pre-registered earnings-v1 test on the learn group's stored prices
// and earnings results, and print the result (docs/research/earnings-v1-design.md).
//
//   npm run research:earnings
//
// Run `npm run research:earnings-fetch` first. This reads only the database: no
// Robinhood, no Claude runs, and never a test-group symbol. It writes the full
// report as JSON to data/research/ (git-ignored). The rules and the pass marks
// are fixed; changing them after a run is tuning and needs a new note.

import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { db } from "@/lib/db";
import { loadReports } from "@/lib/research/earnings-fetch";
import { runEarningsDesign } from "@/lib/research/earnings-v1";
import { loadSeries } from "@/lib/research/fetch";
import { formatEarningsDesign } from "@/lib/research/format-earnings";
import { BENCHMARK, LEARN_V2 } from "@/lib/research/universe";

async function main() {
  const now = new Date();
  const { reports, rejected } = await loadReports(db);
  const series = await loadSeries(db, LEARN_V2, now);
  const [spy] = await loadSeries(db, [BENCHMARK], now);
  const report = runEarningsDesign(series, spy.bars, reports);
  console.log(formatEarningsDesign(report, rejected));
  const dir = path.resolve("data/research");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${report.check}-${now.toISOString().slice(0, 10)}.json`);
  writeFileSync(file, JSON.stringify({ ...report, rejectedRows: rejected }, null, 2));
  console.log(`\nFull report: ${path.relative(process.cwd(), file)}`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
