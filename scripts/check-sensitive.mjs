// Blocks sensitive content from entering the repository, which is public.
//
//   node scripts/check-sensitive.mjs              check what's staged (the pre-commit hook)
//   node scripts/check-sensitive.mjs --pre-push   check the commits being pushed (the pre-push hook; reads git's stdin)
//   node scripts/check-sensitive.mjs --range A..B check the commits in a range
//   node scripts/check-sensitive.mjs --all        check every commit in history (CI, and audits)
//   node scripts/check-sensitive.mjs --worktree   check everything not yet committed: staged,
//                                                 unstaged and new files (npm run audit:all)
//
// What it blocks:
//   1. Files that must never be committed: .env files (except .env.example),
//      databases, the data/ folder, keys and certificates, Claude transcripts,
//      local Claude and Codex settings, and the local terms file below.
//   2. Credentials: private keys, cloud and API tokens, JWTs, and assignments
//      like password = "...".
//   3. Personal details: your home folder path, your git email unless it's a
//      GitHub noreply address, and any term in .sensitive-terms (one per line,
//      git-ignored; put your personal email or name there).
//   4. Real account data, when it's on this machine: account numbers and other
//      identifiers from the probe's saved responses (data/probe), and dollar
//      figures from your portfolio snapshots (the database DATABASE_URL names,
//      even outside the repo, plus dawn.db and data/*.db). These
//      findings never print the value, only where it is.
//
// A line with the comment "check-sensitive: allow" is skipped. Use it only for
// a false positive, and say why on the same line.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// ---- Rules (pure, tested in tests/check-sensitive.test.ts) ----

const FORBIDDEN_FILES = [
  { re: /(^|\/)\.env($|\.(?!example$)[^/]+$)/i, why: "environment file (secrets go in .env, which is never committed)" },
  { re: /\.(db|sqlite|sqlite3)(-journal|-wal|-shm)?$/i, why: "database file" },
  { re: /^data\//, why: "the local data folder (raw broker responses, scratch databases)" },
  { re: /\.(pem|key|p12|pfx|keystore)$/i, why: "key or certificate" },
  { re: /(^|\/)id_(rsa|ed25519|ecdsa)(\.pub)?$/, why: "SSH key" },
  { re: /\.jsonl$/i, why: "transcript or log (Claude transcripts can hold account data)" },
  { re: /(^|\/)\.claude\/settings\.local\.json$/, why: "local Claude settings" },
  { re: /(^|\/)\.codex\//, why: "local Codex settings (Codex can register the Robinhood server there)" },
  { re: /(^|\/)\.sensitive-terms$/, why: "the local list of sensitive terms" },
];

const SECRET_PATTERNS = [
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, why: "private key" },
  { re: /\bAKIA[0-9A-Z]{16}\b/, why: "AWS access key" },
  { re: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{40,}/, why: "GitHub token" },
  { re: /\bxox[abpors]-[A-Za-z0-9-]{10,}/, why: "Slack token" },
  { re: /\bsk-ant-[A-Za-z0-9_-]{20,}/, why: "Anthropic API key" },
  { re: /\bsk-(proj-)?[A-Za-z0-9]{32,}/, why: "API key" },
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/, why: "Google API key" },
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, why: "JWT" },
  {
    re: /\b(password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b\s*[:=]\s*["'][^"'\s]{8,}["']/i,
    why: "hard-coded credential",
  },
];

const ALLOW = "check-sensitive: allow";

/** Keys in broker responses whose values identify you or your account. */
const IDENTIFYING_KEY = /(account_?number|acct_?num|email|phone|ssn|tax_?id|first_name|last_name|full_name|username|user_?id|address)/i;

/**
 * Personal terms to look for: the home folder (as written in any path style),
 * the git email unless it's a noreply address, and the local terms file.
 * @param {{ home: string, username: string, gitEmail?: string, extra?: string[] }} who
 * @returns {{ term: string, why: string }[]}
 */
export function personalTerms({ home, username, gitEmail, extra = [] }) {
  const terms = [];
  const generic = new Set(["", "you", "user", "runner", "root", "admin", "me"]);
  if (username && !generic.has(username.toLowerCase())) {
    const forward = home.replaceAll("\\", "/");
    terms.push(
      { term: forward, why: "your home folder path" },
      { term: forward.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`), why: "your home folder path" },
      { term: home.replaceAll("/", "\\"), why: "your home folder path" },
      { term: home.replaceAll("/", "\\").replaceAll("\\", "\\\\"), why: "your home folder path" },
    );
  }
  if (gitEmail && !/@users\.noreply\.github\.com$/i.test(gitEmail)) terms.push({ term: gitEmail, why: "your git email" });
  for (const t of extra) if (t.trim().length >= 3) terms.push({ term: t.trim(), why: "a term in .sensitive-terms" });
  // Unique, longest first, so the most specific match is reported.
  const seen = new Set();
  return terms
    .filter((t) => (seen.has(t.term.toLowerCase()) ? false : seen.add(t.term.toLowerCase())))
    .sort((a, b) => b.term.length - a.term.length);
}

/** Identifying strings from saved broker responses: account numbers, emails, names. */
export function identifiersFrom(value, key = "", out = new Set()) {
  if (value == null) return out;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") return identifiersFrom(parsed, key, out);
    } catch {
      // not JSON
    }
    if (IDENTIFYING_KEY.test(key) && value.trim().length >= 4) out.add(value.trim());
    return out;
  }
  if (typeof value === "number" && IDENTIFYING_KEY.test(key) && String(value).length >= 6) out.add(String(value));
  if (Array.isArray(value)) for (const v of value) identifiersFrom(v, key, out);
  else if (typeof value === "object") for (const [k, v] of Object.entries(value)) identifiersFrom(v, k, out);
  return out;
}

/**
 * The ways a dollar figure could be written, always with cents: 12345.67 and
 * 12,345.67, or 500.00 for a whole amount. Bare whole numbers ("500") and
 * amounts under $10 are too common in code to block on.
 */
export function moneySpellings(amount) {
  if (!Number.isFinite(amount) || Math.abs(amount) < 10) return [];
  const fixed = Math.abs(amount).toFixed(2);
  const [whole, cents] = fixed.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return [...new Set([fixed, `${grouped}.${cents}`])];
}

/**
 * Checks added lines and file names. `lines` are { file, line, text } for
 * added lines; `files` are paths added or changed. Real-data findings never
 * carry the value.
 * @param {{
 *   files: string[],
 *   lines: { file: string, line: number, text: string }[],
 *   personal?: { term: string, why: string }[],
 *   identifiers?: Iterable<string>,
 *   amounts?: number[],
 * }} input
 * @returns {{ file: string, line: number | null, why: string }[]}
 */
export function findProblems({ files, lines, personal = [], identifiers = [], amounts = [] }) {
  const problems = [];
  for (const file of files) {
    const rule = FORBIDDEN_FILES.find((r) => r.re.test(file));
    if (rule) problems.push({ file, line: null, why: rule.why });
  }
  const idList = [...identifiers].filter((s) => s.length >= 4);
  const amountList = [...new Set(amounts.flatMap(moneySpellings))];
  for (const { file, line, text } of lines) {
    if (text.includes(ALLOW)) continue;
    const add = (why) => problems.push({ file, line, why });
    for (const p of SECRET_PATTERNS) if (p.re.test(text)) add(p.why);
    const lower = text.toLowerCase();
    for (const p of personal) {
      if (lower.includes(p.term.toLowerCase())) {
        add(p.why);
        break;
      }
    }
    if (idList.some((id) => text.includes(id))) add("an identifier from your real Robinhood account (value hidden)");
    if (amountList.some((a) => new RegExp(`(^|[^0-9.,])${a.replaceAll(".", "\\.")}($|[^0-9])`).test(text))) {
      add("a dollar figure from your real portfolio (value hidden)");
    }
  }
  return problems;
}

// ---- Reading git and local data ----

function git(args, input) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 30, input });
}

/** Every line of a new file, as added lines (binary files and the lockfile are skipped). */
export function fileLines(file, text) {
  if (file === "package-lock.json" || text.includes("\u0000")) return [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop(); // the final newline ends a line, it doesn't start one
  return lines.map((line, i) => ({ file, line: i + 1, text: line }));
}

/** Parses `git diff`/`git log -p` output (with -U0) into added lines, skipping the lockfile. */
export function addedLines(patch) {
  const lines = [];
  let file = null;
  let lineNo = 0;
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("+++ ")) {
      file = raw === "+++ /dev/null" ? null : raw.slice(4).replace(/^b\//, "");
      continue;
    }
    const hunk = raw.match(/^@@ -\S+ \+(\d+)/);
    if (hunk) {
      lineNo = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith("+") && file && file !== "package-lock.json") {
      lines.push({ file, line: lineNo, text: raw.slice(1) });
      lineNo++;
    }
  }
  return lines;
}

/**
 * The live database's file, from DATABASE_URL in the environment or in the
 * repo's .env, resolved against the repo like Prisma does. It can live outside
 * the repo (for example to keep it away from sandboxed tools), and its dollar
 * figures must still be checked. Null if it isn't a SQLite file: URL.
 *
 * @param {string} root
 * @param {Record<string, string | undefined>} [env]
 */
export function databaseFile(root, env = process.env) {
  let url = env.DATABASE_URL;
  const envFile = path.join(root, ".env");
  if (!url && existsSync(envFile)) {
    const m = readFileSync(envFile, "utf8").match(/^\s*DATABASE_URL\s*=\s*(["']?)(.*?)\1\s*$/m);
    url = m?.[2];
  }
  if (!url || !url.startsWith("file:")) return null;
  const file = url.slice("file:".length).split("?")[0];
  return file ? path.resolve(root, file) : null;
}

/**
 * @param {string} root
 * @param {Record<string, string | undefined>} [env]
 */
export function readLocalData(root, env = process.env) {
  const identifiers = new Set();
  const amounts = [];
  const probeDir = path.join(root, "data", "probe");
  if (existsSync(probeDir)) {
    for (const name of readdirSync(probeDir, { recursive: true })) {
      const file = path.join(probeDir, String(name));
      if (!statSync(file).isFile()) continue;
      const text = readFileSync(file, "utf8");
      try {
        identifiersFrom(JSON.parse(text), "", identifiers);
      } catch {
        for (const m of text.matchAll(/"account_number"\s*:\s*"([^"]+)"/g)) identifiers.add(m[1]);
      }
    }
  }
  const dbs = [path.join(root, "dawn.db")];
  const live = databaseFile(root, env);
  if (live && !/demo/i.test(path.basename(live)) && !dbs.includes(live)) dbs.push(live);
  const dataDir = path.join(root, "data");
  if (existsSync(dataDir)) {
    for (const name of readdirSync(dataDir)) if (/\.db$/.test(name) && !/demo/i.test(name)) dbs.push(path.join(dataDir, name));
  }
  let Database = null;
  for (const file of dbs.filter((f) => existsSync(f))) {
    try {
      Database ??= requireSqlite(root);
      const db = new Database(file, { readonly: true, fileMustExist: true });
      try {
        for (const r of db.prepare("SELECT accountValue, cash, buyingPower FROM PortfolioSnapshot").all()) {
          amounts.push(r.accountValue, r.cash, r.buyingPower);
        }
        for (const r of db.prepare("SELECT avgCost, marketValue FROM Position").all()) amounts.push(r.avgCost ?? 0, r.marketValue);
      } finally {
        db.close();
      }
    } catch {
      // A database without these tables, or no SQLite driver: nothing to compare against.
    }
  }
  return { identifiers, amounts };
}

function requireSqlite(root) {
  // better-sqlite3 is a project dependency (via the Prisma adapter). Look next
  // to the repo first, then next to this script.
  const { createRequire } = globalThis.process.getBuiltinModule("module");
  try {
    return createRequire(path.join(root, "package.json"))("better-sqlite3");
  } catch {
    return createRequire(import.meta.url)("better-sqlite3");
  }
}

export function readExtraTerms(root) {
  const file = path.join(root, ".sensitive-terms");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

const ZERO = /^0+$/;

/** Revision arguments for the commits a push would send, from the pre-push hook's stdin. */
export function pushRanges(stdin) {
  const ranges = [];
  for (const line of stdin.split(/\r?\n/)) {
    const [, localSha, , remoteSha] = line.trim().split(/\s+/);
    if (!localSha || ZERO.test(localSha)) continue; // deleting a remote ref sends nothing
    ranges.push(remoteSha && !ZERO.test(remoteSha) ? [`${remoteSha}..${localSha}`] : [localSha, "--not", "--remotes"]);
  }
  return ranges;
}

function collect(mode, arg, root) {
  if (mode === "worktree") {
    // Read-only: compares the working tree with HEAD and never touches the index.
    const changed = git(["diff", "HEAD", "--name-only", "--diff-filter=ACMR"]).split("\n").filter(Boolean);
    const untracked = git(["ls-files", "--others", "--exclude-standard"]).split("\n").filter(Boolean);
    const lines = addedLines(git(["diff", "HEAD", "-U0", "--no-color", "--no-ext-diff"]));
    for (const file of untracked) {
      const full = path.join(root, file);
      if (statSync(full).isFile()) lines.push(...fileLines(file, readFileSync(full, "utf8")));
    }
    return { files: [...changed, ...untracked], lines, what: "the uncommitted changes" };
  }
  if (mode === "staged") {
    return {
      files: git(["diff", "--cached", "--name-only", "--diff-filter=ACMR"]).split("\n").filter(Boolean),
      lines: addedLines(git(["diff", "--cached", "-U0", "--no-color", "--no-ext-diff"])),
      what: "the staged changes",
    };
  }
  const revs = mode === "all" ? [["--all"]] : mode === "range" ? [[arg]] : pushRanges(arg);
  const files = new Set();
  const lines = [];
  for (const rev of revs) {
    for (const f of git(["log", "--format=", "--name-only", "--diff-filter=ACMR", ...rev]).split("\n")) if (f) files.add(f);
    lines.push(...addedLines(git(["log", "-p", "-U0", "--no-color", "--no-ext-diff", "--format=", ...rev])));
  }
  return { files: [...files], lines, what: mode === "all" ? "every commit in history" : "the commits being pushed" };
}

function main() {
  const args = process.argv.slice(2);
  const root = git(["rev-parse", "--show-toplevel"]).trim();
  let mode = "staged";
  let arg = null;
  if (args.includes("--all")) mode = "all";
  else if (args.includes("--worktree")) mode = "worktree";
  else if (args.includes("--range")) [mode, arg] = ["range", args[args.indexOf("--range") + 1]];
  else if (args.includes("--pre-push")) [mode, arg] = ["push", readFileSync(0, "utf8")];

  const { files, lines, what } = collect(mode, arg, root);
  let gitEmail = "";
  try {
    gitEmail = git(["config", "user.email"]).trim();
  } catch {
    // no email configured
  }
  const personal = personalTerms({
    home: os.homedir(),
    username: os.userInfo().username,
    gitEmail,
    extra: readExtraTerms(root),
  });
  const { identifiers, amounts } = readLocalData(root);
  const problems = findProblems({ files, lines, personal, identifiers, amounts });

  const scope = `${files.length} files, ${lines.length} added lines in ${what}`;
  const local = identifiers.size || amounts.length ? "; compared against your local account data" : "";
  if (problems.length === 0) {
    console.log(`check-sensitive: OK (${scope}${local}).`);
    return;
  }
  console.error(`check-sensitive: found ${problems.length} problem(s) in ${what}:`);
  for (const p of problems) console.error(`  ${p.file}${p.line ? `:${p.line}` : ""}  ${p.why}`);
  console.error(
    "\nRemove them before committing or pushing. A false positive can be marked with a\n" +
      `"${ALLOW}" comment on the same line, saying why. Already committed? Amend or\n` +
      "rewrite the commit before it's pushed; once pushed, treat any credential as leaked and rotate it.",
  );
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
