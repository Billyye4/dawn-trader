// Run the pre-registered trend-v1 cross-check on the research list's stored
// history and print the verdict (docs/research/trend-v1-cross-check.md).
//
//   npm run research
//
// Run `npm run research:fetch` first. This reads only the database: no
// Robinhood, no Claude runs. It writes the full report as JSON to
// data/research/ (git-ignored). The verdict rule is fixed; changing it after
// a run is tuning and needs a new note.

import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { db } from "@/lib/db";
import { runCrossCheck } from "@/lib/research/crosscheck";
import { loadSeries } from "@/lib/research/fetch";
import { formatReport } from "@/lib/research/format";
import { BENCHMARK, UNIVERSE } from "@/lib/research/universe";

async function main() {
  const now = new Date();
  const series = await loadSeries(db, UNIVERSE, now);
  const [spy] = await loadSeries(db, [BENCHMARK], now);
  if (series.every((s) => s.bars.length === 0)) {
    console.log("No research history yet. Run: npm run research:fetch");
    process.exitCode = 1;
    return;
  }
  const report = runCrossCheck(series, spy.bars);
  console.log(formatReport(report));
  const dir = path.resolve("data/research");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${report.check}-${now.toISOString().slice(0, 10)}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(`\nFull report: ${path.relative(process.cwd(), file)}`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
