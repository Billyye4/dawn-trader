import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import * as check from "../scripts/check-sensitive.mjs";

// Fake credentials are assembled at runtime so this file never contains one
// whole, and neither this check nor gitleaks flags it.
const fake = {
  github: "ghp_" + "A1b2C3d4".repeat(4) + "e5F6",
  aws: "AKIA" + "ABCDEFGHIJKLMNOP",
  anthropic: "sk-" + "ant-" + "x".repeat(30),
  jwt: ["eyJ" + "hbGciOiJIUzI1NiJ9", "eyJ" + "zdWIiOiIxMjM0NTYifQ", "abcdefghijklmnop"].join("."),
};

type Line = { file: string; line: number; text: string };
const line = (text: string, file = "src/x.ts"): Line => ({ file, line: 1, text });
const problems = (input: Partial<Parameters<typeof check.findProblems>[0]>) => check.findProblems({ files: [], lines: [], ...input });

describe("files that must never be committed", () => {
  it("blocks env files, databases, local data, keys, and transcripts", () => {
    const bad = [".env", ".env.local", "config/.env.production", "dawn.db", "data/demo.db", "data/probe/run.json", "x.sqlite-wal", "certs/server.pem", "id_ed25519", "session.jsonl", ".claude/settings.local.json", ".codex/config.toml", "sub/.codex/config.toml", ".sensitive-terms"];
    expect(problems({ files: bad }).map((p) => p.file)).toEqual(bad);
  });

  it("says why a Codex settings file is blocked", () => {
    expect(problems({ files: [".codex/config.toml"] })[0].why).toMatch(/Codex/);
  });

  it("doesn't block files that only mention codex in their name", () => {
    expect(problems({ files: ["docs/codex-notes.md", "src/codex.ts"] })).toEqual([]);
  });

  it("allows the example env file and ordinary source", () => {
    expect(problems({ files: [".env.example", "src/lib/env.ts", "docs/data-model.md", "prisma/schema.prisma"] })).toEqual([]);
  });
});

describe("credentials", () => {
  it("finds tokens and keys", () => {
    for (const secret of Object.values(fake)) {
      expect(problems({ lines: [line(`const t = "${secret}";`)] }), secret.slice(0, 6)).toHaveLength(1);
    }
    expect(problems({ lines: [line("pass" + 'word: "hunter2hunter2"')] })[0].why).toBe("hard-coded credential");
    expect(problems({ lines: [line("-----BEGIN OPENSSH " + "PRIVATE KEY-----")] })[0].why).toBe("private key");
  });

  it("leaves talk about secrets alone", () => {
    const fine = ["Secrets go in .env, which Git ignores.", "const SENSITIVE_KEY = /token|secret/;", 'expect(safeId("../../etc/passwd"))', "password: z.string().min(8)"];
    expect(problems({ lines: fine.map((t) => line(t)) })).toEqual([]);
  });

  it("skips a line marked as a false positive", () => {
    expect(problems({ lines: [line(`"${fake.github}" // check-sensitive: allow, documented example`)] })).toEqual([]);
  });
});

describe("personal details", () => {
  const personal = check.personalTerms({
    home: "C:\\Users\\alice",
    username: "alice",
    gitEmail: "alice@example.com",
    extra: ["Alice Example", "  ", "# a comment is filtered by the reader, not here"],
  });

  it("finds the home folder in every path style, the git email, and listed terms", () => {
    const texts = ["C:/Users/alice/Dawn", "/c/Users/alice/x", "C:\\Users\\alice\\x", '"C:\\\\Users\\\\alice"', "by alice@example.com", "Author: alice example"];
    for (const t of texts) expect(problems({ lines: [line(t)], personal }), t).toHaveLength(1);
  });

  it("ignores a noreply email and generic usernames", () => {
    expect(check.personalTerms({ home: "/home/runner", username: "runner", gitEmail: "1+x@users.noreply.github.com" })).toEqual([]);
    expect(problems({ lines: [line("C:/Users/you/Dawn/backups")], personal })).toEqual([]);
  });
});

describe("real account data", () => {
  it("collects identifiers from saved broker responses, including JSON inside strings", () => {
    const saved = {
      result: JSON.stringify({ data: { accounts: [{ account_number: "5QX19A7", brokerage_account_type: "individual", agentic_allowed: true }] } }),
      profile: { email: "someone@example.com", first_name: "Sam" },
    };
    expect([...check.identifiersFrom(saved)].sort()).toEqual(["5QX19A7", "someone@example.com"]);
  });

  it("blocks them without printing them", () => {
    const found = problems({ lines: [line('account_number: "5QX19A7"', "tests/fixture.ts")], identifiers: ["5QX19A7"] });
    expect(found).toEqual([{ file: "tests/fixture.ts", line: 1, why: "an identifier from your real Robinhood account (value hidden)" }]);
    expect(JSON.stringify(found)).not.toContain("5QX19A7");
  });

  it("matches real dollar figures with cents, in either spelling, but not inside other numbers", () => {
    expect(check.moneySpellings(12345.6)).toEqual(["12345.60", "12,345.60"]);
    expect(check.moneySpellings(500)).toEqual(["500.00"]);
    expect(check.moneySpellings(4.5)).toEqual([]);
    const hit = (t: string) => problems({ lines: [line(t)], amounts: [12345.6] }).length;
    expect(hit("value: 12345.60")).toBe(1);
    expect(hit("$12,345.60 today")).toBe(1);
    expect(hit("112345.60")).toBe(0);
    expect(hit("12345.601")).toBe(0);
    expect(hit("12345")).toBe(0);
  });
});

describe("a dollar figure in an old commit", () => {
  // Made-up readings, one a day at noon. The figure appears on day 5.
  const day = (d: number, h = 12) => Date.UTC(2030, 0, d, h);
  const reading = (at: number, ...amounts: number[]): check.Reading => ({ source: "live.db", at, amounts });
  const readings = [reading(day(1), 100.11), reading(day(3), 100.11), reading(day(5), 987.65), reading(day(6), 100.11)];
  const after = (at: number | undefined, list = readings) => check.firstShownAfter("987.65", at, list);

  it("came first when the account was read on both sides of the commit without it", () => {
    expect(after(day(2))).toBe(true);
  });

  it("counts when the account showed it at or before the commit, even if it has changed since", () => {
    expect(after(day(5))).toBe(false);
    expect(after(day(5, 13))).toBe(false);
    expect(after(day(9))).toBe(false);
  });

  it("counts when Dawn hadn't read the account before the commit", () => {
    expect(after(day(1, 11))).toBe(false);
    expect(after(day(1))).toBe(true); // read at that very moment, without it
  });

  it("counts when no reading falls between the commit and the figure", () => {
    expect(after(day(4))).toBe(false);
    expect(after(day(3))).toBe(false); // the reading at the commit's own moment isn't after it
  });

  it("doesn't call a reading in the commit's own second 'after', because git drops the fraction", () => {
    const second = (ms: number) => [reading(day(1), 100.11), reading(day(2) + ms, 100.11), reading(day(5), 987.65)];
    expect(after(day(2), second(999))).toBe(false);
    expect(after(day(2), second(1000))).toBe(true);
  });

  it("counts when a date is missing or unreadable, on the commit or on a reading", () => {
    expect(after(undefined)).toBe(false);
    expect(after(NaN)).toBe(false);
    expect(after(day(2), [...readings, reading(NaN, 987.65)])).toBe(false);
    expect(after(day(2), [reading(NaN, 100.11), reading(day(3), 100.11), reading(day(5), 987.65)])).toBe(false);
    expect(after(day(2), [reading(day(1), 100.11), reading(NaN, 100.11), reading(day(5), 987.65)])).toBe(false);
    expect(after(day(2), [])).toBe(false);
  });

  it("doesn't depend on the order of the readings", () => {
    expect(after(day(2), readings.toReversed())).toBe(true);
    expect(after(day(5, 13), readings.toReversed())).toBe(false);
  });

  it("needs each database that holds the figure to show it by itself", () => {
    const other = (at: number, amount: number): check.Reading => ({ source: "old.db", at, amounts: [amount] });
    expect(after(day(2), [...readings, other(day(1), 987.65)])).toBe(false);
    // Its own readings can't be borrowed from the other database.
    expect(after(day(2), [...readings, other(day(6), 987.65)])).toBe(false);
    expect(after(day(2), [...readings, other(day(1), 55.55)])).toBe(true);
  });

  const old = { ...line("costs $987.65 today", "tests/a.test.ts"), commit: "abc1234", at: day(2) };
  const run = (input: Partial<Parameters<typeof check.findProblems>[0]>) => {
    const skipped: { file: string; line: number; commit?: string }[] = [];
    return { found: problems({ amounts: [100.11, 987.65], ...input, skipped }), skipped };
  };

  it("is reported as skipped with its commit, and never with the value", () => {
    const { found, skipped } = run({ lines: [old], readings });
    expect(found).toEqual([]);
    expect(skipped).toEqual([{ file: "tests/a.test.ts", line: 1, commit: "abc1234" }]);
  });

  it("is still a problem without readings, which is how every other mode calls it", () => {
    const { found, skipped } = run({ lines: [old] });
    expect(found).toEqual([{ file: "tests/a.test.ts", line: 1, commit: "abc1234", why: "a dollar figure from your real portfolio (value hidden)" }]);
    expect(skipped).toEqual([]);
  });

  it("is still a problem when the same line has a figure the account did show", () => {
    const { found, skipped } = run({ lines: [{ ...old, text: "987.65 and 100.11" }], readings });
    expect(found).toHaveLength(1);
    expect(skipped).toEqual([]);
  });

  it("never excuses an account number, a credential or a personal detail on the same line", () => {
    const text = `987.65 5QX19A7 ${fake.github} me@example.com`;
    const { found } = run({ lines: [{ ...old, text }], readings, identifiers: ["5QX19A7"], personal: [{ term: "me@example.com", why: "your git email" }] });
    expect(found.map((p) => p.why)).toEqual(["GitHub token", "your git email", "an identifier from your real Robinhood account (value hidden)"]);
  });

  it("adds the skipped count to the audit's last line, and nothing when there is none", () => {
    expect(check.skippedNote("check-sensitive: OK (x).\n  Skipped 2 dollar figure(s) your account")).toContain("Skipped 2 old figure(s)");
    expect(check.skippedNote("check-sensitive: OK (x).")).toBe("");
  });

  // The whole command, in a throwaway repository with made-up readings.
  it("is skipped by --all only, and a figure the account had already shown still fails", { timeout: 60_000 }, () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dawn-history-"));
    const repo = path.join(dir, "repo");
    const live = path.join(dir, "live.db");
    const db = new DatabaseSync(live);
    db.exec("CREATE TABLE PortfolioSnapshot (id INTEGER, ts TEXT, accountValue REAL, cash REAL, buyingPower REAL); CREATE TABLE Position (snapshotId INTEGER, avgCost REAL, marketValue REAL);");
    [day(1), day(3), day(5)].forEach((at, i) => db.prepare("INSERT INTO PortfolioSnapshot VALUES (?, ?, ?, 20.02, 20.02)").run(i, new Date(at).toISOString(), i === 2 ? 987.65 : 100.11));
    db.prepare("INSERT INTO Position VALUES (0, 33.33, 444.44)").run();
    db.close();
    const git = (args: string[], at = day(2)) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: new Date(at).toISOString(), GIT_COMMITTER_DATE: new Date(at).toISOString() } }).trim();
    const commit = (file: string, text: string, at: number) => {
      writeFileSync(path.join(repo, file), text);
      git(["add", file]);
      git(["commit", "-q", "-m", file], at);
      return git(["rev-parse", "--short", "HEAD"]);
    };
    const command = (args: string[], input = "") => {
      const r = spawnSync(process.execPath, [path.resolve("scripts/check-sensitive.mjs"), ...args], { cwd: repo, encoding: "utf8", input, env: { ...process.env, DATABASE_URL: `file:${live}` } });
      expect(r.stdout + r.stderr).not.toMatch(/987\.65|444\.44/);
      return { code: r.status, out: r.stdout + r.stderr };
    };
    try {
      mkdirSync(repo);
      git(["init", "-q"]);
      git(["config", "user.email", "test@example.invalid"]);
      git(["config", "user.name", "Test"]);
      commit("a.txt", "hello\n", day(1));
      const early = commit("early.txt", "one\ncosts $987.65\n", day(2));

      const clean = command(["--all"]);
      expect(clean.code).toBe(0);
      expect(clean.out).toContain("Skipped 1 dollar figure(s)");
      expect(clean.out).toContain(`early.txt:2 (commit ${early})`);

      // The same commit isn't excused on its way out.
      expect(command(["--range", "HEAD~1..HEAD"]).code).toBe(1);
      expect(command(["--pre-push"], `refs/heads/x ${git(["rev-parse", "HEAD"])} refs/heads/x ${git(["rev-parse", "HEAD~1"])}\n`).code).toBe(1);

      // A position's figure from day 1, and the skipped figure written again on day 6.
      const held = commit("held.txt", "worth 444.44\n", day(2));
      const late = commit("late.txt", "costs $987.65\n", day(6));
      const dirty = command(["--all"]);
      expect(dirty.code).toBe(1);
      expect(dirty.out).toContain("found 2 problem(s)");
      expect(dirty.out).toContain(`held.txt:1 (commit ${held})  a dollar figure`);
      expect(dirty.out).toContain(`late.txt:1 (commit ${late})  a dollar figure`);
      expect(dirty.out).toContain(`early.txt:2 (commit ${early})`);

      // Not committed yet: every figure counts.
      writeFileSync(path.join(repo, "new.txt"), "costs $987.65\n");
      expect(command(["--worktree"]).code).toBe(1);
      git(["add", "new.txt"]);
      expect(command([]).code).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("the live database, wherever DATABASE_URL puts it", () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  const temp = () => {
    const d = mkdtempSync(path.join(tmpdir(), "dawn-sens-"));
    dirs.push(d);
    return d;
  };

  /** A made-up portfolio database with one snapshot and one position. */
  function makeDb(file: string, accountValue: number) {
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE PortfolioSnapshot (accountValue REAL, cash REAL, buyingPower REAL); CREATE TABLE Position (avgCost REAL, marketValue REAL);");
    db.prepare("INSERT INTO PortfolioSnapshot VALUES (?, ?, ?)").run(accountValue, 111.11, 222.22);
    db.prepare("INSERT INTO Position VALUES (?, ?)").run(33.33, 444.44);
    db.close();
  }

  it("prefers DATABASE_URL from the environment, then .env", () => {
    const root = temp();
    expect(check.databaseFile(root, { DATABASE_URL: "file:./dawn.db" })).toBe(path.join(root, "dawn.db"));
    writeFileSync(path.join(root, ".env"), 'NODE_ENV=development\nDATABASE_URL="file:../elsewhere/live.db"\n');
    expect(check.databaseFile(root, {})).toBe(path.resolve(root, "../elsewhere/live.db"));
    expect(check.databaseFile(root, { DATABASE_URL: "file:./other.db" })).toBe(path.join(root, "other.db"));
  });

  it("handles single quotes, no quotes, absolute paths and query strings", () => {
    const root = temp();
    const outside = path.join(temp(), "live.db");
    writeFileSync(path.join(root, ".env"), `DATABASE_URL='file:${outside}?mode=ro'\n`);
    expect(check.databaseFile(root, {})).toBe(outside);
    writeFileSync(path.join(root, ".env"), `DATABASE_URL=file:${outside}\n`);
    expect(check.databaseFile(root, {})).toBe(outside);
  });

  it("ignores a missing, empty or non-file URL", () => {
    const root = temp();
    expect(check.databaseFile(root, {})).toBeNull();
    expect(check.databaseFile(root, { DATABASE_URL: "postgres://x/y" })).toBeNull();
    expect(check.databaseFile(root, { DATABASE_URL: "file:" })).toBeNull();
    writeFileSync(path.join(root, ".env"), "# DATABASE_URL is set elsewhere\n");
    expect(check.databaseFile(root, {})).toBeNull();
  });

  it("reads dollar figures from a database outside the repo, and blocks them", () => {
    const root = temp();
    const live = path.join(temp(), "live.db");
    makeDb(live, 9876.54);
    const { amounts } = check.readLocalData(root, { DATABASE_URL: `file:${live}` });
    expect(amounts).toEqual(expect.arrayContaining([9876.54, 111.11, 222.22, 33.33, 444.44]));
    expect(problems({ lines: [line("total: 9,876.54")], amounts }).length).toBe(1);
  });

  it("gives each reading its time, with the figures of its own positions", () => {
    const root = temp();
    const file = path.join(root, "dawn.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE PortfolioSnapshot (id TEXT, ts TEXT, accountValue REAL, cash REAL, buyingPower REAL); CREATE TABLE Position (snapshotId TEXT, avgCost REAL, marketValue REAL);");
    db.exec("INSERT INTO PortfolioSnapshot VALUES ('a', '2030-01-01T12:00:00.500+00:00', 10.01, 20.02, 30.03), ('b', NULL, 40.04, 50.05, 60.06);");
    db.exec("INSERT INTO Position VALUES ('a', 70.07, 80.08), ('gone', NULL, 90.09);");
    db.close();
    const { readings } = check.readLocalData(root, {});
    expect(readings).toEqual([
      { source: file, at: Date.UTC(2030, 0, 1, 12) + 500, amounts: [10.01, 20.02, 30.03, 70.07, 80.08] },
      { source: file, at: NaN, amounts: [40.04, 50.05, 60.06] },
      { source: file, at: NaN, amounts: [0, 90.09] }, // a position whose snapshot is missing has no date
    ]);
  });

  it("still compares every figure when the database has no dates, and then skips nothing", () => {
    const root = temp();
    makeDb(path.join(root, "dawn.db"), 1234.56);
    const { amounts, readings } = check.readLocalData(root, {});
    expect(amounts).toEqual(expect.arrayContaining([1234.56, 444.44]));
    expect(readings).toEqual([]);
  });

  it("doesn't read the same database twice, and skips a demo database", () => {
    const root = temp();
    makeDb(path.join(root, "dawn.db"), 1234.56);
    const same = check.readLocalData(root, { DATABASE_URL: "file:./dawn.db" }).amounts;
    expect(same.filter((a: number) => a === 1234.56)).toHaveLength(1);
    const demo = path.join(temp(), "demo.db");
    makeDb(demo, 5555.55);
    expect(check.readLocalData(root, { DATABASE_URL: `file:${demo}` }).amounts).not.toContain(5555.55);
  });

  it("treats a missing database file as nothing to compare", () => {
    const root = temp();
    expect(check.readLocalData(root, { DATABASE_URL: `file:${path.join(root, "gone.db")}` }).amounts).toEqual([]);
  });
});

describe("git plumbing", () => {
  it("reads added lines with their numbers, skipping the lockfile", () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -0,0 +10,2 @@",
      "+one",
      "+two",
      "+++ b/package-lock.json",
      "@@ -1 +1 @@",
      "-old lock",
      "+lock",
    ].join("\n");
    expect(check.addedLines(patch)).toEqual([
      { file: "src/a.ts", line: 10, text: "one" },
      { file: "src/a.ts", line: 11, text: "two" },
    ]);
  });

  it("reads a file's own text as text, even when it looks like git's format", () => {
    const own = ["++ b/package-lock.json", "++ /dev/null", "++ x", "@@ -9 +9 @@", "commit abc1234 1 1", "\\ odd", "-- a/x", "last"];
    const patch = ["--- a/a.txt", "+++ b/a.txt", `@@ -3,2 +5,${own.length} @@ -1 +1 @@`, "--- a/old.txt", "-+++ b/old.txt", ...own.map((t) => `+${t}`), "@@ -20 +30 @@", "-x", "+y"].join("\n");
    expect(check.addedLines(patch)).toEqual([...own.map((text, i) => ({ file: "a.txt", line: 5 + i, text })), { file: "a.txt", line: 30, text: "y" }]);
  });

  it("follows removals, unchanged lines and a missing final newline without losing its place", () => {
    const gone = ["--- a/gone.txt", "+++ /dev/null", "@@ -1,2 +0,0 @@", "-a", "-b", "\\ No newline at end of file"];
    const next = ["--- a/b.txt", "+++ b/b.txt", "@@ -1,2 +1,3 @@", "-one", "\\ No newline at end of file", "+uno", " same", "+dos", "\\ No newline at end of file"];
    expect(check.addedLines([...gone, ...next].join("\n"))).toEqual([
      { file: "b.txt", line: 1, text: "uno" },
      { file: "b.txt", line: 3, text: "dos" },
    ]);
  });

  it("stops, instead of passing, when git's output isn't what it says it is", () => {
    const head = ["+++ b/a.txt", "@@ -0,0 +1,2 @@", "+one"];
    expect(() => check.addedLines(head.join("\n"))).toThrow("nothing was checked");
    expect(() => check.addedLines([...head, "odd", "+two"].join("\n"))).toThrow("nothing was checked");
    expect(() => check.addedLines(["+++ b/a.txt", "@@ -5 +4,0 @@"].join("\n"))).toThrow("nothing was checked");
    expect(() => check.addedLines(["+++ /dev/null", "@@ -0,0 +1 @@", "+one"].join("\n"))).toThrow("nothing was checked");
    expect(check.addedLines(["+++ b/a.txt", "@@ -5 +4,0 @@", "-gone"].join("\n"))).toEqual([]);
  });

  it("reads UTF-16 text in a patch", () => {
    const text = Buffer.from("secret\r\n", "utf16le").toString("utf8");
    expect(check.addedLines(`+++ b/a.txt\n@@ -0,0 +1 @@\n+${text.split("\n")[0]}\n`)).toEqual([{ file: "a.txt", line: 1, text: "secret\r" }]);
  });

  // The whole command, in throwaway repositories.
  const utf16 = (text: string, big = false) => (big ? Buffer.from(text, "utf16le").swap16() : Buffer.from(text, "utf16le"));
  it.each<[string, string, Buffer | string, string]>([
    ["UTF-16 text, as PowerShell writes it", "out.txt", utf16(`\ufeffhello\r\ntoken ${fake.github}\r\n`), "out.txt:2  GitHub token"],
    ["UTF-16 text without a mark, the other way round", "out.txt", utf16(`token ${fake.github}`, true), "out.txt:1  GitHub token"],
    ["a secret inside a binary file", "photo.bin", Buffer.concat([Buffer.from([0, 255, 0, 1, 10]), Buffer.from(` ${fake.github} `), Buffer.from([0, 200])]), "photo.bin:2  GitHub token"],
    ["a database whose name has an accent", "caf\u00e9.db", "x\n", "caf\u00e9.db  database file"],
    ["a key whose name has a space and an accent", "ma cl\u00e9.pem", "x\n", "ma cl\u00e9.pem  key or certificate"],
  ])("blocks %s, before and after it's committed", { timeout: 60_000 }, (_, name, content, expected) => {
    const repo = mkdtempSync(path.join(tmpdir(), "dawn-odd-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
    const blocks = (args: string[], input = "") => {
      const r = spawnSync(process.execPath, [path.resolve("scripts/check-sensitive.mjs"), ...args], { cwd: repo, encoding: "utf8", input, env: { ...process.env, DATABASE_URL: "" } });
      expect(r.stderr.replace(/ \(commit \w+\)/, "")).toContain(expected);
      expect(r.stdout + r.stderr).not.toContain(fake.github);
      expect(r.status).toBe(1);
    };
    try {
      git("init", "-q");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "Test");
      git("commit", "-q", "--allow-empty", "-m", "first");
      // Local settings that ask git to hide or rewrite the file must not work.
      writeFileSync(path.join(repo, ".git", "info", "attributes"), "* -diff diff=hide\n");
      git("config", "diff.hide.textconv", "echo hidden");
      writeFileSync(path.join(repo, name), content);
      blocks(["--worktree"]); // not added yet
      git("add", "-A");
      blocks(["--worktree"]);
      blocks([]);
      git("commit", "-q", "-m", "second");
      blocks(["--pre-push"], `refs/heads/x ${git("rev-parse", "HEAD")} refs/heads/x ${git("rev-parse", "HEAD~1")}\n`);
      blocks(["--all"]);
    } finally {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it.each(["++ %s", "++ b/package-lock.json\n%s", "++ /dev/null\n%s"])("blocks a secret written as %j, at commit, push and in history", { timeout: 60_000 }, (text) => {
    const repo = mkdtempSync(path.join(tmpdir(), "dawn-plus-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
    const code = (args: string[], input = "") => {
      const r = spawnSync(process.execPath, [path.resolve("scripts/check-sensitive.mjs"), ...args], { cwd: repo, encoding: "utf8", input, env: { ...process.env, DATABASE_URL: "" } });
      expect(r.stdout + r.stderr).not.toContain(fake.github);
      if (r.status === 1) expect(r.stderr).toContain("GitHub token");
      return r.status;
    };
    try {
      git("init", "-q");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "Test");
      writeFileSync(path.join(repo, "a.txt"), "hello\n");
      git("add", "a.txt");
      git("commit", "-q", "-m", "first");
      expect(code(["--all"])).toBe(0);
      writeFileSync(path.join(repo, "a.txt"), `hello\n${text.replace("%s", fake.github)}\n`);
      expect(code(["--worktree"])).toBe(1);
      git("add", "a.txt");
      expect(code([])).toBe(1);
      git("commit", "-q", "-m", "second");
      expect(code(["--pre-push"], `refs/heads/x ${git("rev-parse", "HEAD")} refs/heads/x ${git("rev-parse", "HEAD~1")}\n`)).toBe(1);
      expect(code(["--all"])).toBe(1);
    } finally {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("gives each line from history its commit and the later of the commit's two times", () => {
    const patch = ["commit abc1234 100 90", "", "+++ b/a.txt", "@@ -0,0 +1,2 @@", "+one", "+commit def5678 1 1", "commit def5678 200 300", "+++ b/b.txt", "@@ -0,0 +1 @@", "+two"].join("\n");
    expect(check.addedLines(patch)).toEqual([
      { file: "a.txt", line: 1, text: "one", commit: "abc1234", at: 100_000 },
      { file: "a.txt", line: 2, text: "commit def5678 1 1", commit: "abc1234", at: 100_000 }, // a file's text can't pose as a commit
      { file: "b.txt", line: 1, text: "two", commit: "def5678", at: 300_000 },
    ]);
  });

  it("reads every line of a new file, binary or not, skipping the lockfile", () => {
    expect(check.fileLines("notes.md", "one\r\ntwo")).toEqual([
      { file: "notes.md", line: 1, text: "one" },
      { file: "notes.md", line: 2, text: "two" },
    ]);
    expect(check.fileLines("x.txt", "a\n")).toHaveLength(1);
    expect(check.fileLines("empty.txt", "")).toEqual([]);
    expect(check.fileLines("image.png", "PNG\u0000data")).toEqual([{ file: "image.png", line: 1, text: "PNGdata" }]);
    const utf16 = Buffer.from("\ufeffone\r\ntwo\r\n", "utf16le").toString("utf8");
    expect(check.fileLines("notes.txt", utf16).slice(0, 2).map((l: Line) => l.text.replace(/[^a-z]/g, ""))).toEqual(["one", "two"]);
    expect(check.fileLines("package-lock.json", "{}")).toEqual([]);
  });

  it("never inherits a repository from a git hook, so a test can't change this one", () => {
    // Only means something when a hook runs the tests, or with GIT_DIR set by hand (vitest.config.mts).
    expect(Object.keys(process.env).filter((name) => name.startsWith("GIT_"))).toEqual([]);
  });

  // Starts git and node processes: slower than the rest, so its own limit.
  it("checks uncommitted changes with --worktree, new files included, without staging them", { timeout: 30_000 }, () => {
    const repo = mkdtempSync(path.join(tmpdir(), "dawn-worktree-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    const runCheck = () => {
      try {
        return { code: 0, out: execFileSync(process.execPath, [path.resolve("scripts/check-sensitive.mjs"), "--worktree"], { cwd: repo, encoding: "utf8", stdio: "pipe" }) };
      } catch (err) {
        const e = err as { status: number; stderr: string };
        return { code: e.status, out: e.stderr };
      }
    };
    try {
      git("init", "-q");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "Test");
      writeFileSync(path.join(repo, "a.txt"), "hello\n");
      git("add", "a.txt");
      git("commit", "-q", "-m", "first");

      // A changed tracked file and a new untracked one, both clean.
      writeFileSync(path.join(repo, "a.txt"), "hello\nworld\n");
      writeFileSync(path.join(repo, "b.txt"), "fine\n");
      const clean = runCheck();
      expect(clean.code).toBe(0);
      expect(clean.out).toContain("2 files, 2 added lines in the uncommitted changes");

      // A secret in a file git doesn't know about yet is still caught, by file and line.
      writeFileSync(path.join(repo, "c.txt"), `ok\ntoken ${fake.github}\n`);
      const dirty = runCheck();
      expect(dirty.code).toBe(1);
      expect(dirty.out).toContain("c.txt:2");
      expect(dirty.out).not.toContain(fake.github);

      // Nothing was staged.
      expect(git("diff", "--cached", "--name-only")).toBe("");
    } finally {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("turns pre-push input into commit ranges", () => {
    const zero = "0".repeat(40);
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    expect(check.pushRanges(`refs/heads/main ${b} refs/heads/main ${a}\n`)).toEqual([[`${a}..${b}`]]);
    expect(check.pushRanges(`refs/heads/new ${b} refs/heads/new ${zero}\n`)).toEqual([[b, "--not", "--remotes"]]);
    expect(check.pushRanges(`(delete) ${zero} refs/heads/old ${a}\n`)).toEqual([]);
  });
});
