// Run the pre-registered trend-v2 design on the learn group's stored history
// and print the result (docs/research/trend-v2-design.md).
//
//   npm run research:design
//
// Run `npm run research:fetch` first. This reads only the database: no
// Robinhood, no Claude runs, and never a test-group symbol. It writes the full
// report as JSON to data/research/ (git-ignored). The candidates and the pass
// marks are fixed; changing them after a run is tuning and needs a new note.

import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { db } from "@/lib/db";
import { runDesign } from "@/lib/research/design";
import { loadSeries } from "@/lib/research/fetch";
import { formatDesign } from "@/lib/research/format-design";
import { BENCHMARK, LEARN_V2 } from "@/lib/research/universe";

async function main() {
  const now = new Date();
  const series = await loadSeries(db, LEARN_V2, now);
  const [spy] = await loadSeries(db, [BENCHMARK], now);
  const report = runDesign(series, spy.bars);
  console.log(formatDesign(report));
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
