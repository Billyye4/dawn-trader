// Probe the Robinhood MCP through the local Claude CLI.
//
//   npm run probe:robinhood
//
// 1. Checks the CLI is installed and the robinhood-trading server is signed in.
// 2. Lists the server's tools and compares them with Dawn's allowlists.
// 3. Lets the model make a few read-only calls (history and a quote for SPY,
//    the portfolio, positions) so Dawn can learn each tool's arguments and
//    response shape. The gate blocks everything else, including orders.
//
// It prints shapes and date ranges only, never balances or account numbers.
// Raw responses are saved only with --save (npm run probe:robinhood -- --save),
// to data/probe/ (git-ignored), for writing a provider mapping. They contain
// account data, so don't commit or share them, and delete them when done.
//
// Cost: two short Claude runs on Haiku, usually a few cents.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bridgeExplore, BridgeError, serverStatus } from "../src/lib/broker/cli-bridge";
import { dateSpans, parsedOrRaw, redactInput, shapeOf } from "../src/lib/broker/shape";
import { HIDDEN_TOOLS, ORDER_TOOLS, READ_TOOLS } from "../src/lib/broker/tools";

const PROBE_TOOLS = [
  "get_equity_historicals",
  "get_equity_quotes",
  "get_accounts",
  "get_portfolio",
  "get_equity_positions",
];

const PROMPT = `You are helping a program learn the Robinhood MCP tools. Using only the tools available:
1. Get daily price history for SPY covering as many years as the tool allows.
2. Get the current quote for SPY.
3. Find the agentic trading account, then get its portfolio and its equity positions.
Do not place, review, or cancel any order. When done, reply with the single word DONE.`;

async function main() {
  console.log("Checking the Claude CLI and the robinhood-trading server…");
  const status = await serverStatus();
  console.log(`  Claude CLI: ${status.claudeVersion}`);
  console.log(`  Server status: ${status.status}`);
  if (status.status !== "connected") {
    console.log(
      "\nThe server isn't connected. In a terminal, run:\n" +
        "  claude mcp add robinhood-trading --transport http https://agent.robinhood.com/mcp/trading\n" +
        "then start `claude`, type /mcp, and sign in to Robinhood there.",
    );
    process.exitCode = 1;
    return;
  }

  console.log(`\n${status.tools.length} tools on the server.`);
  const known = new Set<string>([...READ_TOOLS, ...ORDER_TOOLS]);
  const missingReads = READ_TOOLS.filter((t) => !status.tools.includes(t));
  if (missingReads.length > 0) console.log(`  Missing read tools Dawn needs: ${missingReads.join(", ")}`);
  // The CLI drops tools your permissions.deny rules block, so order tools are
  // absent while those rules are in place. That's intended until phase 5.
  const hiddenOrders = ORDER_TOOLS.filter((t) => !status.tools.includes(t));
  if (hiddenOrders.length === ORDER_TOOLS.length) {
    console.log("  Order tools are hidden by your Claude deny rules, as intended.");
  } else if (hiddenOrders.length > 0) {
    console.log(`  Some order tools are hidden (${hiddenOrders.join(", ")}), others aren't. Check your Claude deny rules.`);
  } else {
    console.log("  Order tools are visible: your Claude deny rules don't block them. Dawn's gate still blocks orders.");
  }
  // Lean bridge runs hide HIDDEN_TOOLS from the model. A new tool on none of the
  // lists would still be sent, costing tokens, so add it to one. (Tools denied in
  // the CLI's permissions may not appear in this list at all.)
  const listed = new Set<string>([...known, ...HIDDEN_TOOLS]);
  const unknown = status.tools.filter((t) => !listed.has(t));
  if (unknown.length > 0) {
    console.log(`  New tools on no list in src/lib/broker/tools.ts (add them to HIDDEN_TOOLS): ${unknown.join(", ")}`);
  }
  console.log(`  ${status.tools.join(", ")}`);

  console.log("\nRunning read-only calls (orders are blocked)…");
  const run = await bridgeExplore(PROMPT, PROBE_TOOLS, { maxCalls: 8 });
  console.log(`  ${run.results.length} calls, cost ${run.costUsd === null ? "unknown" : `$${run.costUsd.toFixed(4)}`}`);

  for (const r of run.results) {
    console.log(`\n── ${r.tool}`);
    console.log(`   arguments: ${JSON.stringify(redactInput(r.input))}`);
    const value = parsedOrRaw(r.response);
    if (typeof value === "string") console.log(`   text: ${value.slice(0, 160).replace(/\d/g, "#")}`);
    for (const span of dateSpans(value)) {
      console.log(`   dates: ${span.count} rows at ${span.path}, ${span.first} → ${span.last}`);
    }
    console.log(`   shape: ${JSON.stringify(shapeOf(value), null, 2).replaceAll("\n", "\n   ")}`);
  }

  if (!process.argv.includes("--save")) {
    console.log("\nRaw responses not saved. Add -- --save to keep them in data/probe/ (contains account data).");
    return;
  }
  const dir = path.resolve("data/probe");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `probe-${new Date().toISOString().replaceAll(":", "-")}.json`);
  writeFileSync(file, JSON.stringify({ status, results: run.results }, null, 2));
  console.log(`\nRaw responses saved to ${path.relative(process.cwd(), file)} (git-ignored, contains account data).`);
}

main().catch((err) => {
  if (err instanceof BridgeError) {
    console.error(`\n${err.message}${err.detail ? `\n${err.detail}` : ""}`);
  } else {
    console.error(err);
  }
  process.exitCode = 1;
});
