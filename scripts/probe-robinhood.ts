// Probe the Robinhood MCP through the local Claude CLI.
//
//   npm run probe:robinhood
//   npm run probe:robinhood -- --candles   checks the price requests ingest sends instead (candles-check.ts)
//
// 1. Checks the CLI is installed and the robinhood-trading server is signed in.
// 2. Lists the server's tools and compares them with Dawn's allowlists.
// 3. Checks the managed-settings lock (npm run lock:managed), if installed.
// 4. Lets the model make a few read-only calls (history and a quote for SPY,
//    the portfolio, positions, recent orders, the trade approval setting, whether
//    SPY can be traded, the next two weeks of large-company earnings dates) so
//    Dawn can learn each tool's arguments and response shape. The gate blocks
//    everything else, including placing orders.
//
// It prints shapes and date ranges only, never balances or account numbers.
// Raw responses are saved only with --save (npm run probe:robinhood -- --save),
// to data/probe/ (git-ignored), for writing a provider mapping. They contain
// account data, so don't commit or share them, and delete them when done.
//
// Cost: two short Claude runs on Haiku (three with the lock), usually a few cents.

import "dotenv/config";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bridgeExplore, BridgeError, serverStatus } from "../src/lib/broker/cli-bridge";
import { dateSpans, parsedOrRaw, plainWords, redactInput, shapeOf } from "../src/lib/broker/shape";
import { checkManagedLock, MANAGED_SETTINGS_PATH } from "../src/lib/broker/managed-lock";
import { HIDDEN_TOOLS, LOCKED_TOOLS, ORDER_TOOLS, READ_TOOLS } from "../src/lib/broker/tools";

const PROBE_TOOLS = [
  "get_equity_historicals",
  "get_equity_quotes",
  "get_accounts",
  "get_portfolio",
  "get_equity_positions",
  "get_equity_orders",
  "get_trade_approval_setting",
  "get_equity_tradability",
  "get_earnings_calendar",
];

/** Tools whose guide text is printed, while Dawn's parser for them is new. */
const GUIDE_TOOLS = new Set(["get_equity_orders", "get_trade_approval_setting", "get_equity_tradability", "get_earnings_calendar"]);

const PROMPT = `You are helping a program learn the Robinhood MCP tools. Using only the tools available:
1. Get daily price history for SPY covering as many years as the tool allows.
2. Get the current quote for SPY.
3. Find the agentic trading account, then get its portfolio and its equity positions.
4. For that account, get its recent equity orders, and the trade approval setting. Also check whether SPY can be traded in it.
5. Get the earnings calendar for the next 14 days, limited to high-market-cap names.
Do not place, review, or cancel any order. When done, reply with the single word DONE.`;

async function main() {
  if (process.argv.includes("--candles")) {
    const { checkCandles } = await import("./candles-check");
    if (!(await checkCandles())) process.exitCode = 1;
    return;
  }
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

  await checkLock();

  console.log("\nRunning read-only calls (orders are blocked)…");
  const run = await bridgeExplore(PROMPT, PROBE_TOOLS, { maxCalls: 12 });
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
    if (r.tool === "get_equity_tradability") console.log(`   words: ${plainWords((value as { data?: unknown } | null)?.data).join(", ")}`);
    const guide = (value as { guide?: unknown } | null)?.guide;
    if (GUIDE_TOOLS.has(r.tool) && typeof guide === "string") {
      // Robinhood's advice to the model, which describes the fields. Long digit
      // runs are masked in case it ever quotes an account number.
      console.log(`   guide: ${guide.replace(/\d{5,}/g, "[redacted]").replaceAll("\n", "\n          ")}`);
    }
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

/**
 * Reports the managed-settings lock: whether the file is installed and current,
 * and whether it takes effect on its own (a run without your user settings, where
 * only managed deny rules apply, must not list any locked tool).
 */
async function checkLock() {
  const installed = existsSync(MANAGED_SETTINGS_PATH) ? readFileSync(MANAGED_SETTINGS_PATH, "utf8") : null;
  const check = checkManagedLock(installed);
  console.log("\nManaged-settings lock:");
  if (check.state === "missing") {
    console.log("  Not installed. Optional: npm.cmd run lock:managed explains how.");
    return;
  }
  if (check.state === "invalid") {
    console.log(`  ${MANAGED_SETTINGS_PATH} is ${check.detail}. Claude Code won't start until it's fixed or removed.`);
    process.exitCode = 1;
    return;
  }
  if (check.blocksDawn.length > 0) console.log(`  It denies tools Dawn needs: ${check.blocksDawn.join(", ")}. Rebuild it with npm.cmd run lock:managed.`);
  if (check.missing.length > 0) console.log(`  Out of date, missing: ${check.missing.join(", ")}. Rebuild and reinstall with npm.cmd run lock:managed.`);
  const bare = await serverStatus({ withoutUserSettings: true });
  const leaked = LOCKED_TOOLS.filter((t) => bare.tools.includes(t));
  if (bare.status !== "connected") {
    console.log(`  Couldn't check it takes effect: without your user settings the server is ${bare.status}.`);
  } else if (leaked.length > 0) {
    console.log(`  Not in effect: without your user settings these locked tools still appear: ${leaked.join(", ")}.`);
    process.exitCode = 1;
  } else {
    console.log(`  Locked by managed settings: ${check.locked} tools, in effect even without your user settings.`);
  }
}

main().catch((err) => {
  if (err instanceof BridgeError) {
    console.error(`\n${err.message}${err.detail ? `\n${err.detail}` : ""}`);
  } else {
    console.error(err);
  }
  process.exitCode = 1;
});
