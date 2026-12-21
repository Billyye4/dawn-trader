import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { DAWN_TOOLS, PROMPT_VERSION, outputSchema, promptVersionFor, type AgentContext } from "./schema";

export interface AgentReply { raw: string; value: unknown; costUsd: number; sessionId: string | null }
export interface AgentTransport {
  (context: AgentContext, maxUsd: number): Promise<AgentReply>;
}
export class AgentCliError extends Error {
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
export function cliArguments(settings: string, config: string, maxUsd: number, model: string, systemPrompt: string) {
  return ["-p", "--system-prompt", systemPrompt, "--output-format", "json", "--json-schema", JSON.stringify(z.toJSONSchema(outputSchema)),
    "--model", model, "--settings", settings, "--mcp-config", config, "--strict-mcp-config",
    "--setting-sources", "", "--tools", "", "--disable-slash-commands",
    "--allowedTools", DAWN_TOOLS.map(t => "mcp__dawn__" + t).join(","),
    "--permission-mode", "dontAsk", "--max-turns", "12", "--max-budget-usd", String(maxUsd),
    "--no-session-persistence", "--no-chrome"];
}
export function claudeTransport(databaseUrl: string, command: string | string[] = process.env.DAWN_CLAUDE_BIN || "claude", model = "sonnet"): AgentTransport {
  return async (context, maxUsd) => {
    const dir = mkdtempSync(path.join(tmpdir(), "dawn-agent-"));
    const file = (name: string) => path.join(dir, name);
    try {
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
      const args = cliArguments(file("settings.json"), file("mcp.json"), maxUsd, model, promptText(promptVersionFor(context.candidatePolicy)));
      let exitCode: number | null = null;
      const raw = await new Promise<string>((resolve, reject) => {
        const [bin, ...prefix] = Array.isArray(command) ? command : [command];
        const child = spawn(bin, [...prefix, ...args], {
          env: { ...process.env, DAWN_AGENT_DIR: dir }, stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "", bytes = 0, settled = false;
        const fail = (message: string) => {
          if (settled) return; settled = true; clearTimeout(timer); child.kill();
          reject(new AgentCliError(message));
        };
        const timer = setTimeout(() => fail("Agent CLI timed out; budget reservation retained."), 180_000);
        child.on("error", () => fail("Agent CLI could not start; inspect local Claude installation."));
        child.stdout.on("data", d => {
          bytes += d.length;
          if (bytes > 2_000_000) { fail("Agent output exceeded its limit."); return; }
          stdout += d.toString();
        });
        child.stderr.on("data", () => {}); // never log broker/session output
        child.stdin.on("error", () => {});
        child.on("close", code => {
          exitCode = code;
          if (settled) return; settled = true; clearTimeout(timer); resolve(stdout);
        });
        child.stdin.end(START_MESSAGE);
      });
      let parsed: z.infer<typeof envelope>;
      try { parsed = envelope.parse(JSON.parse(raw)); }
      catch { throw new AgentCliError("Agent returned no valid cost/result envelope.", raw); }
      if (exitCode !== 0) throw new AgentCliError("Agent CLI exited unsuccessfully.", raw, parsed.total_cost_usd);
      if (parsed.is_error) throw new AgentCliError("Agent CLI reported an error.", raw, parsed.total_cost_usd);
      if (!existsSync(file("candidate-read"))) throw new AgentCliError("The Dawn read gate was not verified.", raw, parsed.total_cost_usd);
      let value = parsed.structured_output;
      if (value === undefined) {
        try { value = JSON.parse(parsed.result ?? ""); }
        catch { throw new AgentCliError("Agent returned malformed JSON.", raw, parsed.total_cost_usd); }
      }
      return { raw, value, costUsd: parsed.total_cost_usd, sessionId: parsed.session_id ?? null };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
}
