// @ts-check
// A stand-in for `claude -p` in bridge tests. It reads the settings file the
// bridge wrote and runs the real hook commands, the way the CLI does, for each
// tool call in a scenario. No model, no network, no cost.
//
// Scenario (JSON file named by FAKE_CLAUDE_SCENARIO):
//   { calls: [{ tool_name, tool_input, tool_response }], skipGate?: boolean, exitCode?: number, limits?, tokens?, output?, hangMs?: number, noRecord?, isError? }
//   (hangMs: how long to hang after the calls, as the CLI does while a tool takes too long;
//   noRecord: the calls run, but nothing is told about them afterwards; isError: the run ends with an error)
//   A call with `error` instead of tool_response failed, with that text (and `interrupted` if it was cut off).
//   or { runs: [scenario, …] } for one scenario per invocation.
// Each decision is appended to FAKE_CLAUDE_LOG, if set.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const settingsPath = args[args.indexOf("--settings") + 1];
const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
const scenarioFile = String(process.env.FAKE_CLAUDE_SCENARIO);
let scenario = JSON.parse(readFileSync(scenarioFile, "utf8"));
// { runs: [scenario, scenario, …] } gives each invocation its own scenario.
if (Array.isArray(scenario.runs)) {
  const counter = scenarioFile + ".count";
  const n = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
  writeFileSync(counter, String(n + 1));
  scenario = scenario.runs[Math.min(n, scenario.runs.length - 1)];
}

/** @param {string} event @param {string} toolName */
function hooksFor(event, toolName) {
  return (settings.hooks?.[event] ?? [])
    .filter((/** @type {{ matcher: string }} */ m) => m.matcher === "*" || new RegExp(m.matcher).test(toolName))
    .flatMap((/** @type {{ hooks: { command: string }[] }} */ m) => m.hooks);
}

/** @param {string} command @param {object} input */
function runHook(command, input) {
  return spawnSync(command, { shell: true, input: JSON.stringify(input), env: process.env, encoding: "utf8" });
}

const log = (/** @type {object} */ entry) => {
  if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(entry) + "\n");
};

let n = 0;
for (const call of scenario.calls) {
  const tool_use_id = `toolu_fake_${++n}`;
  const base = { session_id: "fake", hook_event_name: "PreToolUse", tool_name: call.tool_name, tool_input: call.tool_input, tool_use_id };

  let allowed = true;
  if (!scenario.skipGate) {
    for (const hook of hooksFor("PreToolUse", call.tool_name)) {
      const res = runHook(hook.command, base);
      if (res.status === 2) {
        allowed = false;
        break;
      }
      const out = res.stdout.trim() ? JSON.parse(res.stdout) : {};
      if (out.hookSpecificOutput?.permissionDecision === "deny") allowed = false;
    }
  }
  log({ tool_name: call.tool_name, allowed });
  if (!allowed) continue;

  if (scenario.noRecord) continue;
  const event = call.error === undefined ? "PostToolUse" : "PostToolUseFailure";
  const outcome = call.error === undefined ? { tool_response: call.tool_response } : { error: call.error, is_interrupt: call.interrupted ?? false };
  for (const hook of hooksFor(event, call.tool_name)) runHook(hook.command, { ...base, hook_event_name: event, ...outcome });
}

if (scenario.hangMs) await new Promise((r) => setTimeout(r, scenario.hangMs));

// The CLI's line-by-line output, as recorded on 2026-12-25: the conversation, with every call
// (blocked ones too) and its result, then the plan's limits and the result. `output` replaces it all.
const lines = scenario.output ?? [
  { type: "system", subtype: "init" },
  ...scenario.calls.flatMap((/** @type {{ tool_name: string, tool_input: unknown, tool_response?: unknown, error?: string }} */ c, /** @type {number} */ i) => [
    { type: "assistant", message: { content: [{ type: "tool_use", id: `toolu_fake_${i + 1}`, name: c.tool_name, input: c.tool_input }] } },
    { type: "user", message: { content: [{ type: "tool_result", content: c.error ?? JSON.stringify(c.tool_response) }] } },
  ]),
  { type: "assistant", message: { content: [{ type: "text", text: "DONE" }] } },
  ...(scenario.limits ? [{ type: "rate_limit_event", rate_limit_info: { unifiedWindows: scenario.limits } }] : []),
  { type: "result", subtype: "success", is_error: scenario.isError ?? false, total_cost_usd: 0.0012, result: "DONE", ...(scenario.tokens ? { modelUsage: { haiku: scenario.tokens } } : {}) },
];
process.stdout.write(lines.map((/** @type {unknown} */ l) => (typeof l === "string" ? l : JSON.stringify(l)) + "\n").join(""));
process.exit(scenario.exitCode ?? 0);
