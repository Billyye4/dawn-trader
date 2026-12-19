// The judgments behind `npm run audit:all`, kept apart from the file and
// process reads so each can be tested with made-up inputs. Every function takes
// text or plain values and returns a result row; none of them reads the disk.
//
// Rows never carry a secret or a value from the user's files: only counts,
// names of settings and Dawn's own tool names.

import { LOCKED_TOOLS, ORDER_TOOLS, SERVER, mcpToolName } from "@/lib/broker/tools";

export type Part = "quality" | "repo" | "pc";
export type Status = "ok" | "warn" | "fail" | "skip";
export interface Row { part: Part; label: string; status: Status; detail: string }

const row = (part: Part, label: string, status: Status, detail: string): Row => ({ part, label, status, detail });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Claude Code's user settings must deny every Robinhood tool Dawn locks away
 * (banking, transfers, everything that writes) plus the three order tools,
 * which only the phase 5 executor may use, through its own allow list.
 */
export function denyRules(settingsText: string | null): Row {
  const label = "Robinhood deny rules";
  if (settingsText === null) return row("pc", label, "fail", "~/.claude/settings.json is missing");
  const parsed = parseJson(settingsText);
  if (!isObject(parsed)) return row("pc", label, "fail", "~/.claude/settings.json isn't a JSON object");
  const permissions = parsed.permissions;
  const deny = isObject(permissions) && Array.isArray(permissions.deny) ? permissions.deny.filter((r): r is string => typeof r === "string") : [];
  const wanted = [...LOCKED_TOOLS, ...ORDER_TOOLS].map(mcpToolName);
  const missing = wanted.filter((t) => !deny.includes(t));
  if (missing.length) {
    const names = missing.map((t) => t.slice(`mcp__${SERVER}__`.length));
    return row("pc", label, "fail", `${missing.length} of ${wanted.length} missing: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ", …" : ""}`);
  }
  return row("pc", label, "ok", `all ${wanted.length} present`);
}

const samePath = (a: string, b: string) => a.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === b.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/**
 * The Robinhood server must be registered for the Dawn project only: never
 * globally, where every Claude session on this PC could reach the account.
 */
export function robinhoodRegistration(claudeJsonText: string | null, projectDir: string): Row {
  const label = "Robinhood registered (Claude)";
  if (claudeJsonText === null) return row("pc", label, "warn", "~/.claude.json not found, so it isn't registered anywhere");
  const parsed = parseJson(claudeJsonText);
  if (!isObject(parsed)) return row("pc", label, "fail", "~/.claude.json isn't a JSON object");
  const has = (v: unknown) => isObject(v) && isObject(v.mcpServers) && SERVER in v.mcpServers;
  const global = has(parsed);
  const projects = isObject(parsed.projects) ? Object.entries(parsed.projects).filter(([, v]) => has(v)).map(([k]) => k) : [];
  const others = projects.filter((p) => !samePath(p, projectDir));
  if (global) return row("pc", label, "fail", "registered globally: every Claude session can reach it");
  if (others.length) return row("pc", label, "fail", `also registered for ${others.length} other folder(s)`);
  if (projects.length === 0) return row("pc", label, "warn", "not registered for Dawn; the worker can't reach Robinhood");
  return row("pc", label, "ok", "this project only");
}

/**
 * Codex mustn't have its own Robinhood entry, globally or in the repo: Dawn
 * reaches Robinhood only through the local Claude CLI, under its deny rules.
 */
export function codexEntries(configToml: string | null, repoCodexFolder: boolean): Row {
  const label = "Robinhood registered (Codex)";
  const lines = (configToml ?? "").split(/\r?\n/);
  const sections = lines.filter((l) => /^\s*\[\s*mcp_servers\.["']?robinhood/i.test(l)).length;
  const urls = lines.filter((l) => !l.trim().startsWith("#") && /agent\.robinhood\.com/i.test(l)).length;
  const problems = [];
  if (sections || urls) problems.push(`${sections + urls} line(s) in ~/.codex/config.toml`);
  if (repoCodexFolder) problems.push("the repo has a .codex folder");
  return problems.length ? row("pc", label, "fail", problems.join("; ")) : row("pc", label, "ok", "none");
}

/** icacls output naming Codex's sandbox users means Codex's sandbox can read the folder. */
export function sandboxAccess(label: string, icaclsText: string | null): Row {
  if (icaclsText === null) return row("pc", label, "skip", "folder not found");
  return /CodexSandbox/i.test(icaclsText) ? row("pc", label, "fail", "Codex's sandbox users have access") : row("pc", label, "ok", "no Codex sandbox access");
}

export interface Listener { address: string; port: number; process: string }
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1)$/;

/**
 * Dawn's servers bind to 127.0.0.1 only. A node process listening on any other
 * address (0.0.0.0, ::, a LAN address) is reachable from the network.
 */
export function listeners(rows: Listener[] | null): Row {
  const label = "Network listeners (node)";
  if (rows === null) return row("pc", label, "skip", "couldn't list them");
  const node = rows.filter((r) => /^node(\.exe)?$/i.test(r.process));
  const exposed = node.filter((r) => !LOOPBACK.test(r.address));
  if (exposed.length) return row("pc", label, "fail", `reachable from the network: ${exposed.map((r) => `${r.address}:${r.port}`).join(", ")}`);
  if (node.length === 0) return row("pc", label, "ok", "none");
  return row("pc", label, "ok", `localhost only: ${[...new Set(node.map((r) => `${r.address}:${r.port}`))].join(", ")}`);
}

/** Windows' System.Volume.BitLockerProtection: 1 on, 3 encrypting, 2 off. */
export function bitlocker(value: number | null): Row {
  const label = "BitLocker (C:)";
  if (value === 1) return row("pc", label, "ok", "on");
  if (value === 3) return row("pc", label, "ok", "encrypting");
  if (value === 2) return row("pc", label, "warn", "off: anyone with the disk can read the database (admin step)");
  return row("pc", label, "warn", value === null ? "couldn't read it" : `state ${value}`);
}

export function probeFolder(files: number | null): Row {
  const label = "data/probe";
  if (files === null || files === 0) return row("pc", label, "ok", "empty");
  return row("pc", label, "warn", `${files} file(s): raw Robinhood output; delete once read`);
}

export function tempFolders(count: number): Row {
  const label = "Leftover dawn-* temp folders";
  return count ? row("pc", label, "warn", `${count}; safe to delete`) : row("pc", label, "ok", "none");
}

/** Paths that must stay out of git, with what each stands for. */
export const MUST_BE_IGNORED: ReadonlyArray<readonly [string, string]> = [
  [".env", "environment file"],
  ["data/x.db", "databases in data/"],
  ["data/probe/x.json", "probe output"],
  ["data/research/x.json", "research reports"],
  [".codex/config.toml", "Codex project settings"],
];

export function ignoredPaths(notIgnored: string[]): Row {
  const label = "Git ignores private paths";
  return notIgnored.length ? row("repo", label, "fail", `not ignored: ${notIgnored.join(", ")}`) : row("repo", label, "ok", `${MUST_BE_IGNORED.length} checked`);
}

/** `npm audit --json`'s metadata.vulnerabilities counts. */
export function npmAudit(jsonText: string | null): Row {
  const label = "npm audit";
  const parsed = jsonText === null ? undefined : parseJson(jsonText);
  const meta = isObject(parsed) && isObject(parsed.metadata) && isObject(parsed.metadata.vulnerabilities) ? parsed.metadata.vulnerabilities : null;
  if (!meta) return row("repo", label, "fail", "couldn't read its result");
  const n = (k: string) => (typeof meta[k] === "number" ? (meta[k] as number) : 0);
  const serious = n("high") + n("critical");
  const total = n("low") + n("moderate") + serious;
  if (serious) return row("repo", label, "fail", `${serious} high or critical, ${total} in all`);
  if (total) return row("repo", label, "warn", `${total} low or moderate`);
  return row("repo", label, "ok", "0 vulnerabilities");
}

/**
 * A command's outcome as a row. On success: the last line matching `summary`
 * (or the last line), and a warning if it reported warnings. On failure: the
 * first error-looking line.
 */
export function commandRow(part: Part, label: string, ok: boolean, output: string, summary?: RegExp): Row {
  const lines = output.split(/\r?\n/).map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim()).filter(Boolean);
  if (ok) {
    const pick = (summary ? lines.filter((l) => summary.test(l)).at(-1) : undefined) ?? lines.at(-1) ?? "";
    const detail = pick.replace(/^check-sensitive: /, "").replace(/\s+/g, " ").slice(0, 110);
    const warnings = lines.some((l) => /\b[1-9]\d* warnings?\b/.test(l));
    return row(part, label, warnings ? "warn" : "ok", detail || "passed");
  }
  const errors = lines.filter((l) => /fail|error|×|problem/i.test(l));
  return row(part, label, "fail", (errors[0] ?? lines.at(-1) ?? "failed").slice(0, 120));
}

const MARK: Record<Status, string> = { ok: "OK  ", warn: "WARN", fail: "FAIL", skip: "SKIP" };
const TITLE: Record<Part, string> = { quality: "Quality", repo: "Privacy and security: repo", pc: "Privacy and security: this PC" };

/** The report, part by part, then a one-line summary. */
export function formatAudit(rows: Row[], parts: Part[]): string {
  const out: string[] = ["1. Completion: not automatic. Compare the work with the plan or request, item by item, and name anything missing or unverified."];
  let n = 2;
  for (const part of parts) {
    out.push("", `${n++}. ${TITLE[part]}`);
    const these = rows.filter((r) => r.part === part);
    const width = Math.max(...these.map((r) => r.label.length), 0);
    for (const r of these) out.push(`   ${MARK[r.status]}  ${r.label.padEnd(width)}  ${r.detail}`);
  }
  const count = (s: Status) => rows.filter((r) => r.status === s).length;
  out.push("", `${count("fail") ? "Audit FAILED" : "Audit passed"}: ${count("ok")} ok, ${count("warn")} warnings, ${count("fail")} failures${count("skip") ? `, ${count("skip")} skipped` : ""}.`);
  return out.join("\n");
}

export const auditFailed = (rows: Row[]) => rows.some((r) => r.status === "fail");
