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
// Like the real CLI (2.1.x): a --json-schema it can't compile stops the run before any model call,
// with nothing on stdout. Its validator knows draft-07, not draft 2020-12.
const argv = process.argv.slice(2);
const arg = (flag) => argv[argv.indexOf(flag) + 1];
let schema = null;
try { schema = JSON.parse(arg("--json-schema")); } catch { /* reported below */ }
if (!schema || (schema.$schema !== undefined && schema.$schema !== "http://json-schema.org/draft-07/schema#")) {
  process.stderr.write(`Error: --json-schema is not a valid JSON Schema: no schema with key or ref "${schema?.$schema}"\n`);
  process.exit(1);
}
if (mode === "silent-exit") process.exit(1);
// The free preflight check's made-up model: the real CLI refuses it with no cost.
if (arg("--model") === "dawn-preflight-no-such-model") {
  if (mode === "preflight-other-error") {
    process.stderr.write("Not logged in\n");
    process.stdout.write(JSON.stringify({ type: "result", is_error: true, total_cost_usd: 0 }));
  } else {
    process.stderr.write('[claude-code:unrecognized_model] {"model":"dawn-preflight-no-such-model"}\n');
    process.stdout.write(JSON.stringify({ type: "result", is_error: mode !== "preflight-accepts", total_cost_usd: mode === "preflight-costs" ? 0.01 : 0 }));
  }
  process.exit(1);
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
// Before the result, the real CLI prints the conversation and the plan's limits.
process.stdout.write(JSON.stringify({ type: "user", message: { content: "FAKE-CONVERSATION-TEXT" } }) + "\n");
const hour = Math.floor(Date.now() / 1000) + 3600;
process.stdout.write(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: {
  five_hour: { utilization: 0.12, resetsAt: hour }, seven_day: { utilization: 0.4, resetsAt: hour } } } }) + "\n");
if (mode === "no-result") process.exit(1);
process.stdout.write(JSON.stringify({ type: "result", total_cost_usd: 0.02, modelUsage: { sonnet: {
    inputTokens: 5, cacheCreationInputTokens: 700, cacheReadInputTokens: 9000, outputTokens: 60 } }, session_id: "fake-agent-session",
  structured_output: mode === "malformed" ? { picks: "bad" } : value }));
if (mode === "exit-error") process.exitCode = 1;
