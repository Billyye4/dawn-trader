import { describe, expect, it } from "vitest";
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
    const bad = [".env", ".env.local", "config/.env.production", "dawn.db", "data/demo.db", "data/probe/run.json", "x.sqlite-wal", "certs/server.pem", "id_ed25519", "session.jsonl", ".claude/settings.local.json", ".sensitive-terms"];
    expect(problems({ files: bad }).map((p) => p.file)).toEqual(bad);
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
      "+lock",
    ].join("\n");
    expect(check.addedLines(patch)).toEqual([
      { file: "src/a.ts", line: 10, text: "one" },
      { file: "src/a.ts", line: 11, text: "two" },
    ]);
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
