import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { CliOutputReader, type CliUsage } from "@/lib/claude-usage/read";
import { DAWN_TOOLS, PROMPT_VERSION, outputSchema, promptVersionFor, type AgentContext } from "./schema";

export interface AgentReply { raw: string; value: unknown; costUsd: number; sessionId: string | null; usage?: CliUsage }
export interface AgentTransport {
  (context: AgentContext, maxUsd: number): Promise<AgentReply>;
}
export class AgentCliError extends Error {
  /** What the run reported about its usage before it failed. */
  usage?: CliUsage;
  constructor(message: string, readonly raw: string | null = null, readonly costUsd: number | null = null) { super(message); }
}
const envelope = z.object({
  type: z.literal("result"), is_error: z.boolean().optional(),
  total_cost_usd: z.number().finite().nonnegative(),
  session_id: z.string().optional(), structured_output: z.unknown().optional(), result: z.string().optional(),
});
/** The one-line user turn; the instructions themselves travel as the system prompt. */
export const START_MESSAGE = "Research today's candidates and return the JSON object.";
/** The versioned instructions, sent with --system-prompt so Claude Code's own default system prompt
 *  (several thousand tokens, resent on every turn) is replaced rather than added to. */
export function promptText(version: string = PROMPT_VERSION) {
  return readFileSync(path.resolve("agent/prompts", version + ".txt"), "utf8");
}
/** The output schema the CLI validates the answer against. The CLI's validator knows JSON Schema
 *  draft-07, not zod 4's default draft 2020-12: with that, it refused every run before calling the
 *  model (first live run, 2026-12-21). */
export function outputJsonSchema() {
  return JSON.stringify(z.toJSONSchema(outputSchema, { target: "draft-7" }));
}
/** Turns in one run. Read one at a time, a candidate takes two (history and performance), and on a
 *  busy day 9 or more of 30 watchlist stocks pass the screen. The cost cap is separate and unchanged. */
export const MAX_TURNS = 30;
/** Past this the run is stopped and its cost is unknown, which blocks later runs until it's settled. */
export const RUN_TIMEOUT_MS = 300_000;
export function cliArguments(settings: string, config: string, maxUsd: number, model: string, systemPrompt: string) {
  return ["-p", "--system-prompt", systemPrompt, "--output-format", "stream-json", "--verbose", "--json-schema", outputJsonSchema(),
    "--model", model, "--settings", settings, "--mcp-config", config, "--strict-mcp-config",
    "--setting-sources", "", "--tools", "", "--disable-slash-commands",
    "--allowedTools", DAWN_TOOLS.map(t => "mcp__dawn__" + t).join(","),
    "--permission-mode", "dontAsk", "--max-turns", String(MAX_TURNS), "--max-budget-usd", String(maxUsd),
    "--no-session-persistence", "--no-chrome"];
}
const defaultCommand = () => process.env.DAWN_CLAUDE_BIN || "claude";

/** Writes the run's context, hook settings and MCP config into dir; returns the CLI arguments. */
function prepareRun(dir: string, databaseUrl: string, context: AgentContext, maxUsd: number, model: string) {
  const file = (name: string) => path.join(dir, name);
  writeFileSync(file("context.json"), JSON.stringify(context));
  const hook = path.resolve("agent/hooks/agent-gate.mjs").replaceAll("\\", "/");
  // Fails closed twice: the gate exits 2 on any error, and onFailure "block" makes the CLI treat
  // a hook that crashes or times out as a block rather than letting the call through.
  writeFileSync(file("settings.json"), JSON.stringify({
    hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `node "${hook}"`, timeout: 15, onFailure: "block" }] }] },
  }));
  writeFileSync(file("mcp.json"), JSON.stringify({ mcpServers: { dawn: {
    command: process.execPath, args: [path.resolve("mcp-server/index.mjs"), file("context.json")],
    env: { DAWN_DATABASE_URL: databaseUrl },
  } } }));
  return cliArguments(file("settings.json"), file("mcp.json"), maxUsd, model, promptText(promptVersionFor(context.candidatePolicy)));
}

interface CliExit { stderr: string; exitCode: number | null }
/** Runs the CLI once, into `reader`. stderr is kept only when asked: a real run never records it. */
function spawnCli(command: string | string[], args: string[], dir: string, reader: CliOutputReader, keepStderr: boolean, timeoutMs: number): Promise<CliExit> {
  return new Promise<CliExit>((resolve, reject) => {
    const [bin, ...prefix] = Array.isArray(command) ? command : [command];
    const child = spawn(bin, [...prefix, ...args], {
      env: { ...process.env, DAWN_AGENT_DIR: dir }, stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true, // see runCli in cli-bridge.ts
    });
    let stderr = "", settled = false;
    const fail = (message: string) => {
      if (settled) return; settled = true; clearTimeout(timer); child.kill();
      reject(new AgentCliError(message));
    };
    const timer = setTimeout(() => fail("Agent CLI timed out; budget reservation retained."), timeoutMs);
    child.on("error", () => fail("Agent CLI could not start; inspect local Claude installation."));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => reader.push(d)); // keeps the result line and the usage, nothing else
    child.stderr.on("data", d => { if (keepStderr && stderr.length < 4000) stderr += d.toString(); }); // never log broker/session output
    child.stdin.on("error", () => {});
    child.on("close", code => {
      if (settled) return; settled = true; clearTimeout(timer); resolve({ stderr, exitCode: code });
    });
    child.stdin.end(START_MESSAGE);
  });
}

export function claudeTransport(databaseUrl: string, command: string | string[] = defaultCommand(), model = "sonnet"): AgentTransport {
  return async (context, maxUsd) => {
    const dir = mkdtempSync(path.join(tmpdir(), "dawn-agent-"));
    const file = (name: string) => path.join(dir, name);
    const reader = new CliOutputReader();
    try {
      const args = prepareRun(dir, databaseUrl, context, maxUsd, model);
      const { exitCode } = await spawnCli(command, args, dir, reader, false, RUN_TIMEOUT_MS);
      const raw = reader.result();
      let parsed: z.infer<typeof envelope>;
      try { parsed = envelope.parse(JSON.parse(raw ?? "")); }
      catch { throw new AgentCliError(`Agent returned no valid cost/result envelope (CLI exit code ${exitCode ?? "none"}).`, raw); }
      if (exitCode !== 0) throw new AgentCliError("Agent CLI exited unsuccessfully.", raw, parsed.total_cost_usd);
      if (parsed.is_error) throw new AgentCliError("Agent CLI reported an error.", raw, parsed.total_cost_usd);
      if (!existsSync(file("candidate-read"))) throw new AgentCliError("The Dawn read gate was not verified.", raw, parsed.total_cost_usd);
      let value = parsed.structured_output;
      if (value === undefined) {
        try { value = JSON.parse(parsed.result ?? ""); }
        catch { throw new AgentCliError("Agent returned malformed JSON.", raw, parsed.total_cost_usd); }
      }
      return { raw: raw ?? "", value, costUsd: parsed.total_cost_usd, sessionId: parsed.session_id ?? null, usage: reader.usage() };
    } catch (error) {
      if (error instanceof AgentCliError) error.usage = reader.usage();
      throw error;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
}

/** A model name no account has: the CLI checks every argument, then refuses the model before any charge. */
export const PREFLIGHT_MODEL = "dawn-preflight-no-such-model";
const PREFLIGHT_CONTEXT: AgentContext = {
  screenRunId: 0, asOf: "2026-01-02T15:00:00Z", sessionDate: "2026-01-02", benchmark: "SPY", benchmarkPrice: 100,
  maxRunUsd: 0.01, monthlyBudgetUsd: 0, candidatePolicy: "screen-only",
  candidates: [{ symbol: "FICTA", score: 100, price: 100, priceAt: "2026-01-02T15:00:00Z", stop: 98, target: 103,
    indicators: {}, backtests: [], gateFailure: "in-sample:min-samples" }],
};
export interface CliCheck { ok: boolean; detail: string }
const firstLine = (text: string) => text.split(/\r?\n/).map(l => l.trim()).find(Boolean)?.slice(0, 300) ?? "";

/** Free check, run by hand with npm run agent -- --check: does the installed CLI accept the
 *  agent's exact arguments? Uses a made-up context and a model name that can't exist, so a
 *  healthy CLI stops at the model with no cost. Nothing is written to the database or log. */
export async function checkAgentCli(databaseUrl: string, command: string | string[] = defaultCommand()): Promise<CliCheck> {
  const dir = mkdtempSync(path.join(tmpdir(), "dawn-agent-check-"));
  try {
    const args = prepareRun(dir, databaseUrl, PREFLIGHT_CONTEXT, 0.01, PREFLIGHT_MODEL);
    const reader = new CliOutputReader();
    const { stderr, exitCode } = await spawnCli(command, args, dir, reader, true, 60_000);
    let parsed: z.infer<typeof envelope>;
    try { parsed = envelope.parse(JSON.parse(reader.result() ?? "")); }
    catch {
      return { ok: false, detail: `The CLI refused the agent's arguments (exit code ${exitCode ?? "none"}): ${firstLine(stderr) || "no message"}` };
    }
    if (parsed.total_cost_usd !== 0) {
      return { ok: false, detail: `The check should be free but the CLI reported $${parsed.total_cost_usd}. Check your Claude usage.` };
    }
    if (!parsed.is_error) return { ok: false, detail: "The CLI accepted a model name that shouldn't exist, so this check can't tell whether the arguments are valid." };
    if (!/model/i.test(stderr + (parsed.result ?? ""))) {
      return { ok: false, detail: `The CLI stopped for another reason: ${firstLine(stderr) || firstLine(parsed.result ?? "") || "no message"}` };
    }
    return { ok: true, detail: "The CLI accepted every agent argument and stopped at the made-up model name, at no cost." };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : "The check failed." };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
