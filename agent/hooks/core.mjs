// @ts-check
// Shared logic for the Claude CLI hooks Dawn installs for one bridge run.
// Plain JavaScript so Node runs it directly as a hook, with no build step.
// The decision logic is pure and unit-tested in tests/bridge-gate.test.ts.

/**
 * @typedef {{ tool: string, input: Record<string, unknown> }} PlannedCall
 * @typedef {{ mode: "exact", calls: PlannedCall[] } | { mode: "explore", tools: string[], maxCalls: number }} Plan
 * @typedef {{ tool_name?: unknown, tool_input?: unknown, tool_use_id?: unknown }} HookEvent
 * @typedef {{ allow: true, claim: number } | { allow: false, reason: string }} Decision
 */

/**
 * Structural equality for JSON values. Key order doesn't matter; types do,
 * so "5" never equals 5.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function jsonEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => jsonEqual(x, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(b, k) &&
        jsonEqual(/** @type {any} */ (a)[k], /** @type {any} */ (b)[k]),
    );
  }
  return false;
}

/**
 * Decides one PreToolUse event against the plan.
 *
 * - exact: the call must match a planned call (name and every argument) that
 *   hasn't been used yet. Each planned call can run once.
 * - explore: the tool must be on the plan's list; any arguments, up to maxCalls.
 *
 * `tryClaim(i)` must atomically claim slot i and return false if it was taken,
 * so parallel tool calls can't both use the same slot.
 *
 * @param {Plan} plan
 * @param {HookEvent} event
 * @param {(slot: number) => boolean} tryClaim
 * @returns {Decision}
 */
export function decide(plan, event, tryClaim) {
  const name = event.tool_name;
  if (typeof name !== "string") return { allow: false, reason: "No tool name." };

  if (plan.mode === "exact") {
    let sawName = false;
    for (let i = 0; i < plan.calls.length; i++) {
      const call = plan.calls[i];
      if (call.tool !== name) continue;
      sawName = true;
      if (jsonEqual(call.input, event.tool_input ?? {}) && tryClaim(i)) {
        return { allow: true, claim: i };
      }
    }
    return {
      allow: false,
      reason: sawName
        ? `Not on Dawn's plan: ${name} with these arguments, or it already ran. Use the exact arguments given.`
        : `Not on Dawn's plan: ${name}. Call only the listed tools.`,
    };
  }

  if (plan.mode === "explore") {
    if (!plan.tools.includes(name)) {
      return { allow: false, reason: `Not allowed in this run: ${name}.` };
    }
    for (let i = 0; i < plan.maxCalls; i++) {
      if (tryClaim(i)) return { allow: true, claim: i };
    }
    return { allow: false, reason: "Call limit for this run reached." };
  }

  return { allow: false, reason: "Unknown plan mode." };
}

/**
 * A safe file-name fragment from a tool_use_id.
 * @param {unknown} id
 */
export function safeId(id) {
  const text = typeof id === "string" ? id : "";
  const cleaned = text.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
  return cleaned || "unknown";
}

/**
 * When a tool result is too large, the CLI saves it to a file and hands the
 * model a short note with the path instead. The file is deleted when the run
 * ends, so the recorder reads it straight away.
 *
 * Returns the file's path only if the note names a file the CLI itself would
 * write for this exact tool: inside the Claude config folder, in a
 * tool-results folder, named after the tool. Anything else returns null, so a
 * crafted response can't make the recorder read an arbitrary file.
 *
 * @param {unknown} response the tool_response
 * @param {string} toolName e.g. mcp__robinhood-trading__get_equity_historicals
 * @param {string} configRoot the Claude config folder (~/.claude)
 * @param {{ resolve: (p: string) => string, sep: string, basename: (p: string) => string, dirname: (p: string) => string }} paths node:path
 * @param {boolean} caseInsensitive true on Windows
 * @returns {string | null}
 */
export function spillPath(response, toolName, configRoot, paths, caseInsensitive) {
  if (typeof response !== "string") return null;
  const firstLine = response.split("\n", 1)[0];
  const match = /exceeds maximum allowed tokens\. Output has been saved to (.+\.txt)\.?$/.exec(firstLine);
  if (!match) return null;

  const file = paths.resolve(match[1]);
  const root = paths.resolve(configRoot) + paths.sep;
  const norm = (/** @type {string} */ s) => (caseInsensitive ? s.toLowerCase() : s);
  if (!norm(file).startsWith(norm(root))) return null;
  if (paths.basename(paths.dirname(file)) !== "tool-results") return null;

  // mcp__robinhood-trading__get_x is saved as mcp-robinhood-trading-get_x-<id>.txt
  const prefix = toolName.replace(/^mcp__/, "mcp-").replace("__", "-") + "-";
  const name = paths.basename(file);
  if (!name.startsWith(prefix) || !/^[A-Za-z0-9_.-]+$/.test(name)) return null;
  return file;
}

/** Reads all of stdin as text. */
export async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/** The run directory Dawn passed in, or exit with a blocking error. */
export function runDir() {
  const dir = process.env.DAWN_BRIDGE_DIR;
  if (!dir) {
    process.stderr.write("DAWN_BRIDGE_DIR is not set; refusing.\n");
    process.exit(2);
  }
  return dir;
}
