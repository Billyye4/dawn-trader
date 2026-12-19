// The whole audit in one command: quality, then privacy and security in the
// repo and on this PC. Run it before every commit, push and PR.
//
//   npm run audit:all              everything (about 2 to 3 minutes)
//   npm run audit:all -- --quick   privacy and security only (skips quality)
//
// Read-only. It prints a table to this terminal and writes nothing. The PC
// checks read only names, permissions, counts and Dawn's own settings, never
// a credential file (~/.claude/.credentials.json is never opened). Exits with
// 1 if anything fails; warnings are for you to decide.
//
// Completion (does the work match the plan?) can't be automated: the report
// starts with a reminder to check it by hand.

import { execFileSync, execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MUST_BE_IGNORED, auditFailed, bitlocker, codexEntries, commandRow, denyRules, formatAudit, ignoredPaths,
  listeners, npmAudit, probeFolder, robinhoodRegistration, sandboxAccess, tempFolders,
  type Listener, type Part, type Row,
} from "@/lib/audit/checks";
import { databaseFile } from "./check-sensitive.mjs";

const root = path.resolve(import.meta.dirname, "..");
const home = os.homedir();
const quick = process.argv.includes("--quick");
const windows = process.platform === "win32";

/** Runs a fixed command line (never user input) and returns whether it passed and what it printed. */
function run(command: string): { ok: boolean; output: string } {
  try {
    const output = execSync(command, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 });
    return { ok: true, output };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, output: `${e.stdout ?? ""}\n${e.stderr ?? ""}` };
  }
}

const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);

function powershell(script: string): string | null {
  try {
    return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

function icacls(dir: string): string | null {
  if (!existsSync(dir)) return null;
  try {
    return execFileSync("icacls", [dir], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

function step(label: string) {
  process.stdout.write(`  ${label}…\n`);
}

const rows: Row[] = [];

if (!quick) {
  console.log("Quality");
  for (const [label, script, summary] of [
    ["Changelog in step", "check:changelog", undefined],
    ["Typecheck", "typecheck", undefined],
    ["Lint", "lint", /problem/],
    ["Tests", "test", /^Tests\s+\d/],
    ["Build", "build", /Compiled|Generating static pages/],
  ] as const) {
    step(label);
    const r = run(`npm run --silent ${script}`);
    rows.push(commandRow("quality", label, r.ok, r.output, summary));
  }
}

console.log("Privacy and security: repo");
step("Sensitive check on uncommitted changes");
{
  const r = run("node scripts/check-sensitive.mjs --worktree");
  rows.push(commandRow("repo", "Sensitive check (uncommitted)", r.ok, r.output));
}
step("Privacy audit (history and GitHub)");
{
  const r = run("node scripts/audit-privacy.mjs");
  rows.push(commandRow("repo", "Privacy audit (history, GitHub)", r.ok, r.output));
}
step("npm audit");
rows.push(npmAudit(run("npm audit --json").output.trim() || null));
{
  const notIgnored = MUST_BE_IGNORED.filter(([p]) => !run(`git check-ignore -q --no-index ${p}`).ok).map(([, what]) => what);
  rows.push(ignoredPaths(notIgnored));
}

console.log("Privacy and security: this PC");
if (!windows) {
  rows.push({ part: "pc", label: "PC checks", status: "skip", detail: "Windows only" });
} else {
  rows.push(sandboxAccess("Codex access to ~/.claude", icacls(path.join(home, ".claude"))));
  const dbFile = databaseFile(root);
  if (dbFile && path.dirname(dbFile) !== path.join(root, "data")) {
    rows.push(sandboxAccess("Codex access to the live database folder", icacls(path.dirname(dbFile))));
  }
  rows.push(denyRules(read(path.join(home, ".claude", "settings.json"))));
  rows.push(robinhoodRegistration(read(path.join(home, ".claude.json")), root));
  rows.push(codexEntries(read(path.join(home, ".codex", "config.toml")), existsSync(path.join(root, ".codex"))));

  const probe = path.join(root, "data", "probe");
  rows.push(probeFolder(existsSync(probe) ? readdirSync(probe, { recursive: true }).filter((f) => statSync(path.join(probe, String(f))).isFile()).length : null));

  const listening = powershell(
    "Get-NetTCPConnection -State Listen | ForEach-Object { [pscustomobject]@{ address = $_.LocalAddress; port = $_.LocalPort; process = (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).Name } } | ConvertTo-Json -Compress",
  );
  let parsed: Listener[] | null = null;
  try {
    const value = listening === null ? null : listening.trim() === "" ? [] : JSON.parse(listening);
    parsed = value === null ? null : (Array.isArray(value) ? value : [value]).map((l) => ({ address: String(l.address), port: Number(l.port), process: String(l.process ?? "") }));
  } catch {
    parsed = null;
  }
  rows.push(listeners(parsed));

  const temp = os.tmpdir();
  rows.push(tempFolders(readdirSync(temp, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith("dawn-")).length));

  const bl = powershell("(New-Object -ComObject Shell.Application).NameSpace('C:').Self.ExtendedProperty('System.Volume.BitLockerProtection')");
  const blValue = bl === null || bl.trim() === "" ? null : Number(bl.trim());
  rows.push(bitlocker(Number.isFinite(blValue) ? blValue : null));
}

const parts: Part[] = quick ? ["repo", "pc"] : ["quality", "repo", "pc"];
console.log(`\n${formatAudit(rows, parts)}`);
if (!quick) console.log("The build step replaced .next: if your dashboard is running, restart it so it serves this build.");
if (auditFailed(rows)) process.exitCode = 1;
