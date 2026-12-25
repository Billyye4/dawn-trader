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
// Your balance changes, so a made-up figure in an old commit can match it one
// day. With --all, a dollar figure your account first showed after the commit is
// reported as skipped, not as a problem (`firstShownAfter`). Nothing else is ever
// skipped, and every other mode compares every figure.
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
 * Whether your account first showed this figure after a commit, so the commit
 * can't have copied it. True only when Dawn had read the account before the
 * commit, and read it again after the commit but before the figure appeared.
 * Each database has to show that by itself. False whenever a date is missing.
 * @param {string} spelling a figure as `moneySpellings` writes it
 * @param {number | undefined} committedAt milliseconds, to the whole second
 * @param {Reading[]} readings
 */
export function firstShownAfter(spelling, committedAt, readings) {
  let shown = false;
  for (const source of new Set(readings.map((r) => r.source))) {
    const own = readings.filter((r) => r.source === source);
    const having = own.filter((r) => r.amounts.some((a) => moneySpellings(a).includes(spelling)));
    if (having.length === 0) continue;
    shown = true;
    // A missing date, here or on the commit, is NaN or undefined: every comparison below is then false.
    const first = Math.min(...having.map((r) => r.at));
    const before = own.some((r) => r.at <= committedAt);
    // Git keeps whole seconds, so a reading in the commit's own second isn't "after".
    const between = own.some((r) => r.at >= committedAt + 1000 && r.at < first);
    if (!before || !between) return false;
  }
  return shown;
}

/**
 * One time Dawn read your account, and the dollar figures it saw.
 * @typedef {{ source: string, at: number, amounts: number[] }} Reading
 */

/**
 * Checks added lines and file names. `lines` are { file, line, text } for
 * added lines, plus the commit and its time when they come from history; `files`
 * are paths added or changed. Real-data findings never carry the value.
 *
 * Give `readings` only for old commits: a dollar figure your account first showed
 * after the line's commit then goes in `skipped` instead of being a problem.
 * @param {{
 *   files: string[],
 *   lines: { file: string, line: number, text: string, commit?: string, at?: number }[],
 *   personal?: { term: string, why: string }[],
 *   identifiers?: Iterable<string>,
 *   amounts?: number[],
 *   readings?: Reading[],
 *   skipped?: { file: string, line: number, commit?: string }[],
 * }} input
 * @returns {{ file: string, line: number | null, why: string, commit?: string }[]}
 */
export function findProblems({ files, lines, personal = [], identifiers = [], amounts = [], readings = [], skipped = [] }) {
  const problems = [];
  for (const file of files) {
    const rule = FORBIDDEN_FILES.find((r) => r.re.test(file));
    if (rule) problems.push({ file, line: null, why: rule.why });
  }
  const idList = [...identifiers].filter((s) => s.length >= 4);
  const amountList = [...new Set(amounts.flatMap(moneySpellings))];
  for (const { file, line, text, commit, at } of lines) {
    if (text.includes(ALLOW)) continue;
    const where = commit ? { file, line, commit } : { file, line };
    const add = (why) => problems.push({ ...where, why });
    for (const p of SECRET_PATTERNS) if (p.re.test(text)) add(p.why);
    const lower = text.toLowerCase();
    for (const p of personal) {
      if (lower.includes(p.term.toLowerCase())) {
        add(p.why);
        break;
      }
    }
    if (idList.some((id) => text.includes(id))) add("an identifier from your real Robinhood account (value hidden)");
    const figures = amountList.filter((a) => new RegExp(`(^|[^0-9.,])${a.replaceAll(".", "\\.")}($|[^0-9])`).test(text));
    if (figures.some((a) => !firstShownAfter(a, at, readings))) add("a dollar figure from your real portfolio (value hidden)");
    else if (figures.length > 0) skipped.push(where);
  }
  return problems;
}

/** For audit:privacy's last line, which is all audit:all shows: how many figures `--all` said it skipped. */
export function skippedNote(output) {
  const n = output.match(/^\s*Skipped (\d+) dollar figure/m)?.[1];
  return n ? ` Skipped ${n} old figure(s); npm run audit:privacy says where.` : "";
}

// ---- Reading git and local data ----

function git(args, input) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 30, input });
}

/**
 * How every patch is asked for. `--text` because git calls a UTF-16 file (what
 * PowerShell's > can write) binary, and would leave its lines out.
 */
const PATCH = ["-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--text"];

/** UTF-16 puts a zero byte beside every plain letter. Without them it reads like any text. */
const plain = (text) => text.replaceAll("\u0000", "");

/** File names from a git command run with -z, exactly as they are. Without it, git writes "caf\303\251.db", quotes included. */
const names = (args) => git(args).split("\u0000").filter(Boolean);

/** Every line of a new file, as added lines (the lockfile is skipped). */
export function fileLines(file, text) {
  if (file === "package-lock.json") return [];
  const lines = plain(text).split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop(); // the final newline ends a line, it doesn't start one
  return lines.map((line, i) => ({ file, line: i + 1, text: line }));
}

/**
 * `git log --format` for `addedLines`: the commit, and when it was committed and written.
 */
export const COMMIT_LINE = "commit %h %ct %at";

const UNREADABLE = "check-sensitive: can't read git's output, so nothing was checked";

/**
 * Parses `git diff`/`git log -p` output (with -U0) into added lines, skipping the
 * lockfile. With COMMIT_LINE in the log, each line also carries its commit and
 * the later of the commit's two times.
 *
 * Each "@@" header says how many lines follow it. Those are always a file's own
 * text, even when they look like git's: an added "++ b/x" shows as "+++ b/x".
 */
export function addedLines(patch) {
  const lines = [];
  let file = null;
  let lineNo = 0;
  let removed = 0; // lines still to come in this hunk
  let added = 0;
  let from = {};
  for (const raw of patch.split("\n")) {
    if (removed > 0 || added > 0) {
      if (raw.startsWith("+")) {
        if (file === null) throw new Error(UNREADABLE);
        if (file !== "package-lock.json") lines.push({ file, line: lineNo, text: plain(raw.slice(1)), ...from });
        lineNo++;
        added--;
      } else if (raw.startsWith("-")) removed--;
      else if (raw.startsWith(" ")) {
        // An unchanged line, which some git settings show even with -U0.
        lineNo++;
        added--;
        removed--;
      }
      else if (!raw.startsWith("\\")) throw new Error(UNREADABLE); // "\ No newline at end of file"
      continue;
    }
    const commit = raw.match(/^commit ([0-9a-f]+) (\d+) (\d+)$/);
    if (commit) {
      from = { commit: commit[1], at: Math.max(Number(commit[2]), Number(commit[3])) * 1000 };
      file = null;
      continue;
    }
    if (raw.startsWith("+++ ")) {
      file = raw === "+++ /dev/null" ? null : raw.slice(4).replace(/^b\//, "");
      continue;
    }
    const hunk = raw.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      removed = Number(hunk[1] ?? 1);
      lineNo = Number(hunk[2]);
      added = Number(hunk[3] ?? 1);
    }
  }
  if (removed > 0 || added > 0) throw new Error(UNREADABLE);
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
  const readings = [];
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
        // Last, so a database without dates still has every figure compared above.
        readings.push(...datedReadings(db, file));
      } finally {
        db.close();
      }
    } catch {
      // A database without these tables, or no SQLite driver: nothing to compare against.
    }
  }
  return { identifiers, amounts, readings };
}

/** Each portfolio snapshot with its time, and the figures of the positions in it. */
function datedReadings(db, source) {
  const time = (ts) => (ts == null ? NaN : new Date(ts).getTime());
  const byId = new Map();
  for (const r of db.prepare("SELECT id, ts, accountValue, cash, buyingPower FROM PortfolioSnapshot").all()) {
    byId.set(r.id, { source, at: time(r.ts), amounts: [r.accountValue, r.cash, r.buyingPower] });
  }
  const undated = { source, at: NaN, amounts: [] };
  for (const r of db.prepare("SELECT snapshotId, avgCost, marketValue FROM Position").all()) {
    (byId.get(r.snapshotId) ?? undated).amounts.push(r.avgCost ?? 0, r.marketValue);
  }
  return undated.amounts.length > 0 ? [...byId.values(), undated] : [...byId.values()];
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
    const changed = names(["diff", "HEAD", "-z", "--name-only", "--diff-filter=ACMR"]);
    const untracked = names(["ls-files", "-z", "--others", "--exclude-standard"]);
    const lines = addedLines(git(["diff", "HEAD", ...PATCH]));
    for (const file of untracked) {
      const full = path.join(root, file);
      if (statSync(full).isFile()) lines.push(...fileLines(file, readFileSync(full, "utf8")));
    }
    return { files: [...changed, ...untracked], lines, what: "the uncommitted changes" };
  }
  if (mode === "staged") {
    return {
      files: names(["diff", "--cached", "-z", "--name-only", "--diff-filter=ACMR"]),
      lines: addedLines(git(["diff", "--cached", ...PATCH])),
      what: "the staged changes",
    };
  }
  const revs = mode === "all" ? [["--all"]] : mode === "range" ? [[arg]] : pushRanges(arg);
  const files = new Set();
  const lines = [];
  for (const rev of revs) {
    for (const f of names(["log", "-z", "--format=", "--name-only", "--diff-filter=ACMR", ...rev])) files.add(f);
    // One at a time: spreading a whole history into one call can overflow the stack.
    for (const l of addedLines(git(["log", "-p", ...PATCH, `--format=${COMMIT_LINE}`, ...rev]))) lines.push(l);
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
  const { identifiers, amounts, readings } = readLocalData(root);
  const skipped = [];
  // Only old commits may skip a figure. What's about to be committed or pushed never does.
  const problems = findProblems({ files, lines, personal, identifiers, amounts, readings: mode === "all" ? readings : [], skipped });
  const at = (p) => `${p.file}${p.line ? `:${p.line}` : ""}${p.commit ? ` (commit ${p.commit})` : ""}`;
  const note = skipped.length
    ? `\n  Skipped ${skipped.length} dollar figure(s) your account first showed after the commit (value hidden):` + skipped.map((p) => `\n    ${at(p)}`).join("")
    : "";

  const scope = `${files.length} files, ${lines.length} added lines in ${what}`;
  const local = identifiers.size || amounts.length ? "; compared against your local account data" : "";
  if (problems.length === 0) {
    console.log(`check-sensitive: OK (${scope}${local}).${note}`);
    return;
  }
  console.error(`check-sensitive: found ${problems.length} problem(s) in ${what}:`);
  for (const p of problems) console.error(`  ${at(p)}  ${p.why}`);
  if (note) console.error(note.slice(1));
  console.error(
    "\nRemove them before committing or pushing. A false positive can be marked with a\n" +
      `"${ALLOW}" comment on the same line, saying why. Already committed? Amend or\n` +
      "rewrite the commit before it's pushed; once pushed, treat any credential as leaked and rotate it.",
  );
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
