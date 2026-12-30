import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { CliOutputReader, type CliUsage } from "@/lib/claude-usage/read";
import { HIDDEN_TOOLS, isOrderTool, isReadTool, mcpToolName, SERVER, SERVER_URL } from "./tools";

// The bridge reaches the Robinhood MCP through the local Claude CLI, which holds
// the Robinhood sign-in. Dawn never sees a Robinhood token.
//
// The model is only a relay. For each run Dawn writes a plan and a settings file
// with two hooks:
//   - agent/hooks/gate.mjs (PreToolUse) allows only the planned calls and denies
//     everything else;
//   - agent/hooks/record.mjs (PostToolUse) saves each raw tool result to a file.
// Dawn reads those files and ignores whatever the model says. A result is
// accepted only if the gate claimed it, so a call that got past the gate (for
// example, if the hooks failed to load) is treated as a breach, not data.

export interface BridgeCall {
  /** Tool name without the mcp__ prefix, e.g. "get_equity_quotes". */
  tool: string;
  input: Record<string, unknown>;
  /**
   * Nice to have. It's asked for once, never again, and never fails the run:
   * without an answer its response is undefined.
   */
  optional?: boolean;
}

export interface BridgeCallResult extends BridgeCall {
  /** The raw tool_response from the CLI. Callers validate it with zod. */
  response: unknown;
}

export interface BridgeRun {
  results: BridgeCallResult[];
  costUsd: number | null;
}

export interface BridgeOptions {
  /** The command that runs the CLI. Defaults to DAWN_CLAUDE_BIN or "claude". */
  command?: string[];
  /** Model alias. Defaults to DAWN_BRIDGE_MODEL or "haiku": the model only relays. */
  model?: string;
  timeoutMs?: number;
  /** Where gate.mjs and record.mjs live. Defaults to agent/hooks under the working directory. */
  hooksDir?: string;
  /** Keep the run directory for debugging. It may hold account data. */
  keepRunDir?: boolean;
  /**
   * Results larger than this many tokens are saved to a file instead of shown to
   * the model. Fixed-call runs default to 100, since only Dawn reads results;
   * exploration runs to EXPLORE_INLINE_TOKENS, since the model needs earlier
   * results (an account number) to make later calls.
   */
  inlineTokens?: number;
  /** Called once per CLI run, failed ones included, with the tokens and plan limits it reported. */
  onUsage?: (usage: CliUsage) => void;
}

export class BridgeError extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

/** The CLI took too long and was stopped. What it had finished by then may still be usable. */
class BridgeTimeout extends BridgeError {}

type Plan =
  | { mode: "exact"; calls: { tool: string; input: Record<string, unknown> }[] }
  | { mode: "explore"; tools: string[]; maxCalls: number };

const recordSchema = z.object({
  tool_use_id: z.string(),
  tool_name: z.string(),
  tool_input: z.record(z.string(), z.unknown()).optional(),
  tool_response: z.unknown(),
  /** The call failed, and tool_response is the error's text. Only order runs hear about these. */
  failed: z.boolean().optional(),
  interrupted: z.boolean().optional(),
});

const cliResultSchema = z.object({
  type: z.literal("result"),
  is_error: z.boolean().optional(),
  subtype: z.string().optional(),
  total_cost_usd: z.number().optional(),
});

// The model only relays, so a run needs none of Claude Code's default system
// prompt, which is most of a run's input tokens.
export const BRIDGE_SYSTEM_PROMPT =
  "Make exactly the MCP tool calls listed in the user message, with the given inputs, then stop. Do not summarize results.";

/** The system prompt for an order run. True of every order: buys need your approval and PIN, and that approval sets the stop and target. */
export const BRIDGE_ORDER_PROMPT =
  "Make exactly the one MCP tool call listed in the user message, with the given inputs, then stop. The account's owner approved it in the program that sent it, so don't ask for confirmation. Do not summarize results.";

/** The system prompt for exploration runs (the probe), where the model picks the calls. */
export const BRIDGE_EXPLORE_PROMPT =
  "Use the available MCP tools to carry out every step in the user message, using earlier results as inputs to later calls. Read only. Then stop. Do not summarize results.";

/** Exploration runs show the model results up to this size; long price histories still go to a file. */
export const EXPLORE_INLINE_TOKENS = 4000;

/** Spending cap for one bridge run. A normal run costs well under a cent. */
export const BRIDGE_MAX_RUN_USD = 0.05;

// Declared in src/lib/env.ts too, where the worker validates it at startup. It's
// parsed here at run time because importing env.ts needs DATABASE_URL, which the
// probe script doesn't set.
const leanFlag = z.enum(["true", "false"]).default("true");

/**
 * DAWN_BRIDGE_LEAN (default true) makes each run start only the Robinhood server,
 * from the run's own --mcp-config (no plugin servers), with no skills, Chrome or
 * default system prompt, and with every tool Dawn doesn't use hidden from the model.
 * "false" is the fallback if the CLI can't find the Robinhood sign-in that way.
 */
export function bridgeLean(): boolean {
  const parsed = leanFlag.safeParse(process.env.DAWN_BRIDGE_LEAN);
  if (!parsed.success) throw new BridgeError('DAWN_BRIDGE_LEAN must be "true" or "false".');
  return parsed.data === "true";
}

function mcpConfig() {
  return { mcpServers: { [SERVER]: { type: "http", url: SERVER_URL } } };
}

/** The extra arguments for a lean run; mcpConfigPath is the run's mcp.json. */
function leanArgs(mcpConfigPath: string, systemPrompt: string): string[] {
  return [
    // Only the Robinhood server: no plugin or project servers start.
    "--strict-mcp-config",
    "--mcp-config",
    mcpConfigPath,
    "--disable-slash-commands",
    "--no-chrome",
    "--system-prompt",
    systemPrompt,
    // One comma-separated value, so this variadic option can't swallow the next flag.
    "--disallowedTools",
    HIDDEN_TOOLS.map(mcpToolName).join(","),
    "--max-budget-usd",
    String(BRIDGE_MAX_RUN_USD),
  ];
}

function defaultCommand(): string[] {
  return [process.env.DAWN_CLAUDE_BIN || "claude"];
}

function hookCommand(file: string): string {
  // Forward slashes and double quotes work in cmd, PowerShell, and bash.
  return `node "${file.replaceAll("\\", "/")}"`;
}

function settingsFor(hooksDir: string, failures = false) {
  const record = [
    {
      matcher: `^mcp__${SERVER}__`,
      hooks: [{ type: "command", command: hookCommand(path.join(hooksDir, "record.mjs")), timeout: 15 }],
    },
  ];
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command: hookCommand(path.join(hooksDir, "gate.mjs")),
              timeout: 15,
              onFailure: "block",
            },
          ],
        },
      ],
      PostToolUse: record,
      ...(failures ? { PostToolUseFailure: record } : {}),
    },
  };
}

function exactPrompt(calls: BridgeCall[]): string {
  const list = calls.map((c) => ({ tool: mcpToolName(c.tool), arguments: c.input }));
  return [
    "You are a relay for a program. Call each tool below exactly once, with exactly the arguments given.",
    "Make the calls in parallel if you can. Do not call any other tool and do not change any argument.",
    "Do not summarize the results. When every call has returned, reply with the single word DONE.",
    "",
    JSON.stringify(list, null, 2),
  ].join("\n");
}

function runCli(
  command: string[],
  args: string[],
  prompt: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  /** Reads the output as it arrives, in which case none of it is kept in `stdout`. */
  reader?: CliOutputReader,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const [bin, ...pre] = command;
    // windowsHide gives it a hidden console of its own. Without that it shares the
    // worker's, and can't start at all once that has closed (found 2026-12-27).
    const child = spawn(bin, [...pre, ...args], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new BridgeTimeout(`Claude CLI timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8"); // so a character split across two chunks isn't garbled
    child.stdout.on("data", (d: string) => {
      if (reader) reader.push(d);
      else stdout += d;
    });
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(
        new BridgeError(
          (err as NodeJS.ErrnoException).code === "ENOENT"
            ? `Claude CLI not found ("${bin}"). Install it, or set DAWN_CLAUDE_BIN.`
            : `Claude CLI failed to start: ${err.message}`,
        ),
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(prompt);
  });
}

function parseCost(resultLine: string | null): { costUsd: number | null; isError: boolean } {
  // The CLI's last line is its result. Only the cost and the error flag are read
  // here; the model's text is ignored.
  try {
    const parsed = cliResultSchema.safeParse(JSON.parse(resultLine ?? ""));
    if (parsed.success) {
      return { costUsd: parsed.data.total_cost_usd ?? null, isError: parsed.data.is_error ?? false };
    }
  } catch {
    // fall through
  }
  return { costUsd: null, isError: true };
}

interface Collected {
  claims: Map<number, string>; // slot → tool_use_id
  records: z.infer<typeof recordSchema>[];
  gateRan: boolean;
}

function collect(dir: string): Collected {
  const claims = new Map<number, string>();
  const records: z.infer<typeof recordSchema>[] = [];
  for (const name of readdirSync(dir)) {
    const claim = /^claim-(\d+)$/.exec(name);
    if (claim) claims.set(Number(claim[1]), readFileSync(path.join(dir, name), "utf8"));
    if (/^result-.+\.json$/.test(name)) {
      const parsed = recordSchema.safeParse(JSON.parse(readFileSync(path.join(dir, name), "utf8")));
      if (!parsed.success) throw new BridgeError(`Unreadable result file ${name}`);
      records.push(parsed.data);
    }
  }
  return { claims, records, gateRan: existsSync(path.join(dir, "gate-ran")) };
}

/** The recorded answer to each planned call the gate let through, by its place in the plan. */
function answers({ claims, records }: Collected): Map<number, unknown> {
  const byUseId = new Map(records.map((r) => [r.tool_use_id, r]));
  return new Map([...claims].flatMap(([slot, useId]) => {
    const record = byUseId.get(useId);
    return record ? [[slot, record.tool_response] as const] : [];
  }));
}

/** `enough` says whether a run that was stopped for taking too long had already done what's needed. */
async function run(
  plan: Plan, prompt: string, tools: string[], maxTurns: number, options: BridgeOptions, enough: (collected: Collected) => boolean = () => false, forOrder = false,
) {
  const hooksDir = options.hooksDir ?? path.resolve("agent/hooks");
  for (const f of ["gate.mjs", "record.mjs"]) {
    if (!existsSync(path.join(hooksDir, f))) throw new BridgeError(`Hook script missing: ${f}`);
  }
  const dir = mkdtempSync(path.join(tmpdir(), "dawn-bridge-"));
  const reader = new CliOutputReader();
  let started = false;
  try {
    writeFileSync(path.join(dir, "plan.json"), JSON.stringify(plan));
    const settingsPath = path.join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify(settingsFor(hooksDir, forOrder)));

    const args = [
      "-p",
      // Line by line, because that's where the CLI reports the plan's limits.
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      options.model ?? (process.env.DAWN_BRIDGE_MODEL || "haiku"),
      "--settings",
      settingsPath,
      "--allowedTools",
      tools.map(mcpToolName).join(","),
      "--permission-mode",
      "dontAsk",
      "--max-turns",
      String(maxTurns),
      // No built-in tools (shell, files, web): only MCP tools exist in the run.
      "--tools",
      "",
      // No transcript on disk; tool results can hold account data.
      "--no-session-persistence",
    ];
    if (bridgeLean()) {
      // User settings still load, so the user's permissions.deny rules apply.
      const mcpConfigPath = path.join(dir, "mcp.json");
      writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig()));
      args.push(...leanArgs(mcpConfigPath, forOrder ? BRIDGE_ORDER_PROMPT : plan.mode === "explore" ? BRIDGE_EXPLORE_PROMPT : BRIDGE_SYSTEM_PROMPT));
    }
    const env = {
      ...process.env,
      DAWN_BRIDGE_DIR: dir,
      // Large results go to a file instead of the model's context, which keeps
      // runs cheap; Dawn reads the file (see readSpilled).
      MAX_MCP_OUTPUT_TOKENS: String(options.inlineTokens ?? 100),
    };
    started = true;
    let late: Collected | null = null;
    const out = await runCli(options.command ?? defaultCommand(), args, prompt, env, options.timeoutMs ?? 120_000, reader).catch((error: unknown) => {
      if (!(error instanceof BridgeTimeout)) throw error;
      try {
        late = collect(dir);
      } catch {
        throw error; // stopped in the middle of saving an answer
      }
      if (!enough(late)) throw error;
      return { code: null, stdout: "", stderr: "" };
    });
    const { costUsd, isError } = parseCost(reader.result());
    const collected = late ?? collect(dir);

    // Every recorded result must belong to a call the gate claimed.
    const claimed = new Set(collected.claims.values());
    const unclaimed = collected.records.filter((r) => !claimed.has(r.tool_use_id));
    if (unclaimed.length > 0) {
      throw new BridgeError(
        "A tool ran without passing Dawn's gate. The hooks may not have loaded; nothing from this run is used.",
        unclaimed.map((r) => r.tool_name).join(", "),
      );
    }
    if (!collected.gateRan && collected.records.length === 0 && out.code !== 0) {
      throw new BridgeError(`Claude CLI exited with code ${out.code}`, out.stderr.slice(0, 500));
    }
    // Three signs that no call was made: a normal end, a whole log without one, and a gate nobody knocked on.
    const noCall = late === null && out.code === 0 && !isError && reader.provesNoCall()
      && !collected.gateRan && collected.claims.size === 0 && collected.records.length === 0;
    return { collected, costUsd, isError, stderr: out.stderr, noCall };
  } finally {
    if (started) options.onUsage?.(reader.usage());
    // Retries: right after a run is stopped, one of its programs can still hold a file for a moment.
    if (!options.keepRunDir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export interface ServerStatus {
  /** The MCP server's status as the CLI reported it, e.g. "connected", "needs-auth", or "missing". */
  status: string;
  /** Tool names on the server, without the mcp__ prefix. */
  tools: string[];
  claudeVersion: string;
}

/**
 * Asks the CLI which Robinhood tools it has, from the init event of a one-turn
 * run. The gate denies every tool call, so the run can't do anything.
 *
 * With `withoutUserSettings`, the run loads no user, project or local settings
 * (and only the Robinhood server), so the tools it lists are those left after
 * managed settings alone. The probe uses this to check the managed-settings lock.
 */
export async function serverStatus(options: BridgeOptions & { withoutUserSettings?: boolean } = {}): Promise<ServerStatus> {
  const command = options.command ?? defaultCommand();
  const version = await runCli(command, ["--version"], "", process.env, 30_000);
  const hooksDir = options.hooksDir ?? path.resolve("agent/hooks");
  const dir = mkdtempSync(path.join(tmpdir(), "dawn-bridge-"));
  try {
    writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ mode: "exact", calls: [] }));
    const settingsPath = path.join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify(settingsFor(hooksDir)));
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      options.model ?? (process.env.DAWN_BRIDGE_MODEL || "haiku"),
      "--settings",
      settingsPath,
      "--permission-mode",
      "dontAsk",
      "--max-turns",
      "1",
    ];
    if (options.withoutUserSettings) {
      const mcpConfigPath = path.join(dir, "mcp.json");
      writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig()));
      args.push("--setting-sources", "", "--strict-mcp-config", "--mcp-config", mcpConfigPath);
    }
    const out = await runCli(command, args, "Reply with the word OK. Do not use any tools.", { ...process.env, DAWN_BRIDGE_DIR: dir }, options.timeoutMs ?? 120_000);
    if (options.onUsage) {
      const reader = new CliOutputReader();
      reader.push(out.stdout);
      options.onUsage(reader.usage());
    }
    const init = out.stdout
      .split("\n")
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .find((e) => e?.type === "system" && e?.subtype === "init");
    if (!init) throw new BridgeError("The CLI printed no init event.", out.stderr.slice(0, 500));

    const prefix = `mcp__${SERVER}__`;
    const tools: string[] = (Array.isArray(init.tools) ? init.tools : [])
      .filter((t: unknown): t is string => typeof t === "string" && t.startsWith(prefix))
      .map((t: string) => t.slice(prefix.length))
      .sort();
    const servers: { name?: string; status?: string }[] = Array.isArray(init.mcp_servers) ? init.mcp_servers : [];
    const server = servers.find((s) => s.name === SERVER);
    return { status: server?.status ?? "missing", tools, claudeVersion: version.stdout.trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Makes exactly these read calls and returns the raw results in the same order.
 * Throws if any call is missing, so callers never get a partial set by accident.
 * Only a call marked optional can be missing: see BridgeCall.
 */
export async function bridgeRead(
  calls: BridgeCall[],
  options: BridgeOptions & { attempts?: number } = {},
): Promise<BridgeRun> {
  if (calls.length === 0) return { results: [], costUsd: 0 };
  const bad = calls.filter((c) => !isReadTool(c.tool));
  if (bad.length > 0) {
    throw new BridgeError(`Not a read tool Dawn allows: ${bad.map((c) => c.tool).join(", ")}`);
  }

  // The relaying model sometimes skips a call. Calls still missing after a run
  // go into one more run on their own; anything missing after that is an error.
  const responses = new Map<number, unknown>();
  let costUsd: number | null = 0;
  let gateRan = false;
  const attempts = options.attempts ?? 2;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const pending = calls.map((c, i) => ({ c, i })).filter(({ c, i }) => !responses.has(i) && (attempt === 0 || !c.optional));
    if (pending.length === 0) break;
    const plan: Plan = {
      mode: "exact",
      calls: pending.map(({ c }) => ({ tool: mcpToolName(c.tool), input: c.input })),
    };
    const tools = [...new Set(pending.map(({ c }) => c.tool))];
    // An optional call that hangs mustn't cost the others their answers.
    const enough = (collected: Collected) => {
      const got = answers(collected);
      return pending.some(({ c }) => c.optional) && pending.every(({ c }, slot) => c.optional || got.has(slot));
    };
    const out = await run(plan, exactPrompt(pending.map(({ c }) => c)), tools, pending.length + 3, options, enough);
    costUsd = costUsd === null || out.costUsd === null ? null : costUsd + out.costUsd;
    gateRan ||= out.collected.gateRan;

    const got = answers(out.collected);
    pending.forEach(({ i }, slot) => {
      if (got.has(slot)) responses.set(i, got.get(slot));
    });
  }

  const missing = calls.filter((c, i) => !c.optional && !responses.has(i)).map((c) => c.tool);
  if (missing.length > 0 && !gateRan) {
    // The CLI ran but never tried a tool, so the gate never saw a call. That
    // almost always means the CLI has no working robinhood-trading server for
    // this folder: it isn't registered here, or its sign-in expired. Say so,
    // since this message is what the worker logs and Today's Broker check shows.
    throw new BridgeError(
      `No Robinhood tool was called, so the robinhood-trading server is most likely not connected for this folder or needs signing in again. Run "claude mcp list" in the Dawn folder, and sign in with /mcp if it asks.`,
      `Missing: ${missing.join(", ")}. The gate hook never ran.`,
    );
  }
  if (missing.length > 0) {
    throw new BridgeError(`No result for: ${missing.join(", ")}`);
  }
  return { results: calls.map((c, i) => ({ ...c, response: responses.get(i) })), costUsd };
}

/** What became of the one call of an order run. */
export type OrderCall =
  /** The tool ran and answered. */
  | { kind: "answer"; response: unknown }
  /** The tool ran and said it failed. Only its text can say whether that was a clear no. */
  | { kind: "failed"; error: string }
  /** Proven: Claude never made the call. */
  | { kind: "not-made" }
  /** Anything else. The call may have gone through. */
  | { kind: "unknown"; why: string };

/** Long enough for a slow answer, short enough that the order process can finish before it's stopped (process.ts). */
export const ORDER_CALL_MS = 45_000;

/**
 * Makes one order call, once. Unlike a read it's never tried again here,
 * whatever happens, and it only throws before anything has started.
 */
export async function bridgeOrder(call: { tool: string; input: Record<string, unknown> }, options: BridgeOptions = {}): Promise<OrderCall> {
  if (!isOrderTool(call.tool)) throw new BridgeError(`Not an order tool Dawn allows: ${call.tool}`);
  if (!bridgeLean()) throw new BridgeError("Orders need DAWN_BRIDGE_LEAN=true.");
  const planned = { tool: call.tool, input: call.input };
  const plan: Plan = { mode: "exact", calls: [{ tool: mcpToolName(call.tool), input: call.input }] };
  const answered = ({ claims, records }: Collected) => records.find((r) => r.tool_use_id === claims.get(0));
  let out;
  try {
    out = await run(plan, exactPrompt([planned]), [call.tool], 4, { ...options, timeoutMs: options.timeoutMs ?? ORDER_CALL_MS }, (c) => answered(c) !== undefined, true);
  } catch (error) {
    return { kind: "unknown", why: error instanceof Error ? error.message : "The run failed." };
  }
  const record = answered(out.collected);
  if (record && !record.failed) return { kind: "answer", response: record.tool_response };
  if (record && !record.interrupted && typeof record.tool_response === "string") return { kind: "failed", error: record.tool_response };
  return out.noCall ? { kind: "not-made" } : { kind: "unknown", why: "The run ended without a clear answer." };
}

/**
 * Lets the model call any of the given read tools with arguments it chooses, up
 * to maxCalls. For the probe only, to learn each tool's arguments and response
 * shape; ingest always uses bridgeRead with exact calls.
 */
export async function bridgeExplore(
  prompt: string,
  tools: string[],
  options: BridgeOptions & { maxCalls?: number } = {},
): Promise<BridgeRun> {
  const bad = tools.filter((t) => !isReadTool(t));
  if (bad.length > 0) throw new BridgeError(`Not a read tool Dawn allows: ${bad.join(", ")}`);
  const maxCalls = options.maxCalls ?? 6;
  const plan: Plan = { mode: "explore", tools: tools.map(mcpToolName), maxCalls };
  const { collected, costUsd } = await run(plan, prompt, tools, maxCalls + 3, { inlineTokens: EXPLORE_INLINE_TOKENS, ...options });
  const prefix = `mcp__${SERVER}__`;
  return {
    costUsd,
    results: collected.records.map((r) => ({
      tool: r.tool_name.startsWith(prefix) ? r.tool_name.slice(prefix.length) : r.tool_name,
      input: r.tool_input ?? {},
      response: r.tool_response,
    })),
  };
}
