// @ts-check
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readStdin } from "./core.mjs";
try {
  const dir = process.env.DAWN_AGENT_DIR;
  if (!dir) throw new Error("No agent context.");
  const context = JSON.parse(readFileSync(path.join(dir, "context.json"), "utf8"));
  const event = JSON.parse(await readStdin());
  const tools = ["candidates", "history", "performance", "portfolio"].map(t => "mcp__dawn__" + t);
  let allow = tools.includes(event.tool_name);
  if (["mcp__dawn__history", "mcp__dawn__performance"].includes(event.tool_name)) {
    allow &&= context.candidates.some((/** @type {{symbol:string}} */ c) => c.symbol === event.tool_input?.symbol);
  }
  if (allow && event.tool_name === "mcp__dawn__candidates") writeFileSync(path.join(dir, "candidate-read"), "1");
  process.stdout.write(JSON.stringify({ hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: allow ? "allow" : "deny",
    permissionDecisionReason: allow ? "Read-only Dawn research tool." : "Outside Dawn's frozen research scope.",
  } }));
} catch { process.exit(2); }
