// The managed-settings lock: an admin-only Claude Code settings file that denies
// the Robinhood tools no Claude session on this machine should ever use
// (LOCKED_TOOLS). Your user settings can be edited by any program running as you;
// this file can only be changed by an administrator, and nothing a user, project
// or command-line flag sets can lift its deny rules.
//
// It does not protect the Robinhood sign-in itself: a program that reads the
// CLI's saved sign-in can call Robinhood without Claude. See
// docs/research/unattended-orders.md.

import { LOCKED_TOOLS, mcpToolName, ORDER_TOOLS, READ_TOOLS, SERVER } from "./tools";

/** Where Claude Code reads managed settings on Windows. */
export const MANAGED_SETTINGS_PATH = "C:\\Program Files\\ClaudeCode\\managed-settings.json";

export interface ManagedSettings {
  permissions: { deny: string[] };
}

/** The lock file's contents, built from Dawn's tool lists. */
export function buildManagedSettings(): ManagedSettings {
  return { permissions: { deny: LOCKED_TOOLS.map(mcpToolName) } };
}

export type LockCheck =
  | { state: "missing" }
  | { state: "invalid"; detail: string }
  /** `missing` lists LOCKED_TOOLS the file doesn't deny; `blocksDawn` lists Dawn's own tools it denies. */
  | { state: "ok" | "outdated"; locked: number; missing: string[]; blocksDawn: string[] };

/** Compares an installed managed-settings file (its text, or null if absent) with LOCKED_TOOLS. */
export function checkManagedLock(text: string | null): LockCheck {
  if (text === null) return { state: "missing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { state: "invalid", detail: `not valid JSON (${(err as Error).message})` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { state: "invalid", detail: "not a JSON object" };
  }
  const deny = (parsed as { permissions?: { deny?: unknown } }).permissions?.deny;
  const rules = Array.isArray(deny) ? deny.filter((r): r is string => typeof r === "string") : [];
  const prefix = `mcp__${SERVER}__`;
  const denied = new Set(rules.filter((r) => r.startsWith(prefix)).map((r) => r.slice(prefix.length)));
  const missing = LOCKED_TOOLS.filter((t) => !denied.has(t));
  const ours = new Set<string>([...READ_TOOLS, ...ORDER_TOOLS]);
  const blocksDawn = [...denied].filter((t) => ours.has(t));
  // A rule naming the whole server (mcp__robinhood-trading) would block Dawn too.
  if (rules.some((r) => r === `mcp__${SERVER}` || r === `${prefix}*`)) blocksDawn.push("every tool on the server");
  return {
    state: missing.length === 0 && blocksDawn.length === 0 ? "ok" : "outdated",
    locked: LOCKED_TOOLS.length - missing.length,
    missing,
    blocksDawn,
  };
}
