import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
const dir = process.env.DAWN_AGENT_DIR;
const context = JSON.parse(readFileSync(path.join(dir, "context.json"), "utf8"));
const mode = process.env.FAKE_AGENT_MODE || "valid";
// Lets a test see exactly what the transport passed: its argv and its stdin.
if (process.env.FAKE_AGENT_CAPTURE) {
  writeFileSync(process.env.FAKE_AGENT_CAPTURE, JSON.stringify({ args: process.argv.slice(2), stdin: readFileSync(0, "utf8") }));
}
if (mode !== "skip-gate") {
  const gate = path.resolve("agent/hooks/agent-gate.mjs");
  for (const tool_name of ["mcp__robinhood-trading__place_equity_order", "Bash", "mcp__dawn__candidates"]) {
    const result = spawnSync(process.execPath, [gate], {
      input: JSON.stringify({ tool_name, tool_input: {} }), env: process.env, encoding: "utf8",
    });
    const decision = JSON.parse(result.stdout || "{}").hookSpecificOutput?.permissionDecision;
    if ((tool_name === "mcp__dawn__candidates") !== (decision === "allow")) process.exit(2);
  }
}
const value = { picks: [{ symbol: context.candidates[0].symbol, thesis: "Process fixture", risks: ["Test only"], confidence: 0.5 }] };
process.stdout.write(JSON.stringify({ type: "result", total_cost_usd: 0.02, session_id: "fake-agent-session",
  structured_output: mode === "malformed" ? { picks: "bad" } : value }));
if (mode === "exit-error") process.exitCode = 1;
