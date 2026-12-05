// Stored bars only; no broker, model or order access.
import "dotenv/config";
import { db } from "@/lib/db";
import { runScreen } from "@/lib/screen/run";

async function main() {
  const args = process.argv.slice(2);
  let kind: "live" | "replay" = "live";
  let asOf = new Date();
  if (args.length) {
    if (args.length !== 2 || args[0] !== "--as-of" || !/^\d{4}-\d{2}-\d{2}$/.test(args[1])) {
      throw new Error("Usage: npm run screen [-- --as-of YYYY-MM-DD]");
    }
    asOf = new Date(args[1] + "T12:00:00.000Z");
    if (!Number.isFinite(asOf.getTime()) || asOf.toISOString().slice(0, 10) !== args[1] || asOf > new Date()) {
      throw new Error("Replay requires a valid calendar date in the past.");
    }
    kind = "replay";
  }
  const run = await runScreen(db, { asOf, kind });
  const rows = await db.screenResult.findMany({ where: { screenRunId: run.id } });
  // Counts only: CLI logs are safe to share.
  console.log(`Screen #${run.id} (${kind}, ${run.ruleSetVersion}): ${rows.length} screened, ${rows.filter(r => r.passed).length} passed screen, ${rows.filter(r => r.eligible).length} passed both gates.`);
}
main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; })
  .finally(() => db.$disconnect());
