import "dotenv/config";
import { db } from "@/lib/db";
import { agentConfig } from "@/lib/agent/config";
import { checkAgentCli, claudeTransport } from "@/lib/agent/cli";
import { runAgent } from "@/lib/agent/run";
import { scoreSuggestions } from "@/lib/agent/scoring";

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--score" && args.length === 1) {
    console.log("Scores written: " + await scoreSuggestions(db, new Date())); return;
  }
  if (args[0] === "--check" && args.length === 1) {
    const check = await checkAgentCli(agentConfig().databaseUrl);
    console.log((check.ok ? "OK: " : "FAILED: ") + check.detail);
    if (!check.ok) process.exitCode = 1;
    return;
  }
  if (args[0] === "--recover" && args.length === 1) {
    const run = await db.agentRun.findUnique({ where: { runningSlot: "live" } });
    if (!run) { console.log("No stranded agent run."); return; }
    let alive = true;
    try { process.kill(run.ownerPid, 0); } catch { alive = false; }
    if (alive) throw new Error("The owner process is still alive; recovery refused.");
    await db.agentRun.update({ where: { id: run.id }, data: { status: "failed", finishedAt: new Date(),
      runningSlot: null, detail: "Recovered after owner process exited; unresolved cost reservation retained." } });
    console.log("Recovered stranded run; verify usage and settle its cost before another run."); return;
  }
  if (["--settle", "--settle-ingest"].includes(args[0]) && args.length === 3) {
    const id = Number(args[1]), usd = Number(args[2]);
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isFinite(usd) || usd < 0 || args[2].trim() === "") throw new Error("Invalid run id or cost.");
    if (args[0] === "--settle-ingest") {
      const ingest = await db.ingestRun.findUniqueOrThrow({ where: { id } });
      if (ingest.status === "running" || ingest.costUsd !== null || ingest.provider !== "robinhood") throw new Error("Only finished unresolved Robinhood usage can be settled.");
      await db.ingestRun.update({ where: { id }, data: { costUsd: usd } });
      console.log("Ingest usage settled for #" + id); return;
    }
    const run = await db.agentRun.findUniqueOrThrow({ where: { id } });
    if (run.status !== "failed" || run.runningSlot || run.costUsd !== null) throw new Error("Only a finished failed run with unknown cost can be settled.");
    await db.agentRun.update({ where: { id }, data: { costUsd: usd,
      detail: "User settled reported Claude usage after checking billing. " + (run.detail ?? "") } });
    console.log("Usage settled for run #" + id); return;
  }
  if (args.length) throw new Error("Usage: npm run agent [-- --score | --check | --recover | --settle ID USD | --settle-ingest ID USD]");
  const cfg = agentConfig();
  const run = await runAgent(db, cfg, claudeTransport(cfg.databaseUrl, undefined, cfg.model));
  console.log("Agent #" + run.id + ": " + run.status + (run.detail ? " - " + run.detail : ""));
}
main().catch(error => { console.error(error instanceof Error ? error.message : "Agent operation failed."); process.exitCode = 1; })
  .finally(() => db.$disconnect());
