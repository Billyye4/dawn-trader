import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decide, jsonEqual, safeId, spillPath } from "../agent/hooks/core.mjs";
import { pathToFileURL } from "node:url";
import { BRIDGE_EXPLORE_PROMPT, BRIDGE_SYSTEM_PROMPT, bridgeExplore, EXPLORE_INLINE_TOKENS, bridgeRead, BridgeError } from "@/lib/broker/cli-bridge";
import { HIDDEN_TOOLS, ORDER_TOOLS, READ_TOOLS } from "@/lib/broker/tools";

const Q = "mcp__robinhood-trading__get_equity_quotes";
const H = "mcp__robinhood-trading__get_equity_historicals";

describe("gate decision", () => {
  const plan = {
    mode: "exact" as const,
    calls: [
      { tool: Q, input: { symbols: ["AAA", "BBB"] } },
      { tool: H, input: { symbol: "AAA", interval: "day", span: "year" } },
    ],
  };
  const freshClaims = () => {
    const taken = new Set<number>();
    return (i: number) => (taken.has(i) ? false : (taken.add(i), true));
  };

  it("allows a planned call, ignoring key order", () => {
    const d = decide(plan, { tool_name: H, tool_input: { span: "year", interval: "day", symbol: "AAA" } }, freshClaims());
    expect(d).toEqual({ allow: true, claim: 1 });
  });

  it("allows each planned call only once", () => {
    const claim = freshClaims();
    const event = { tool_name: Q, tool_input: { symbols: ["AAA", "BBB"] } };
    expect(decide(plan, event, claim).allow).toBe(true);
    expect(decide(plan, event, claim).allow).toBe(false);
  });

  it("denies changed arguments, including a number sent as a string", () => {
    const claim = freshClaims();
    expect(decide(plan, { tool_name: Q, tool_input: { symbols: ["AAA"] } }, claim).allow).toBe(false);
    expect(decide(plan, { tool_name: Q, tool_input: { symbols: ["BBB", "AAA"] } }, claim).allow).toBe(false);
    expect(jsonEqual({ qty: 5 }, { qty: "5" })).toBe(false);
  });

  it("denies tools that are not on the plan", () => {
    for (const tool_name of ["mcp__robinhood-trading__place_equity_order", "Bash", "WebFetch", undefined]) {
      expect(decide(plan, { tool_name, tool_input: {} }, freshClaims()).allow).toBe(false);
    }
  });

  it("explore mode allows listed tools up to the call limit", () => {
    const explore = { mode: "explore" as const, tools: [Q], maxCalls: 2 };
    const claim = freshClaims();
    expect(decide(explore, { tool_name: Q, tool_input: { anything: 1 } }, claim).allow).toBe(true);
    expect(decide(explore, { tool_name: Q, tool_input: {} }, claim).allow).toBe(true);
    expect(decide(explore, { tool_name: Q, tool_input: {} }, claim).allow).toBe(false);
    expect(decide(explore, { tool_name: H, tool_input: {} }, freshClaims()).allow).toBe(false);
  });

  it("makes tool_use_ids safe for file names", () => {
    expect(safeId("toolu_01AbC")).toBe("toolu_01AbC");
    expect(safeId("../../etc/passwd")).toBe("etcpasswd");
    expect(safeId(42)).toBe("unknown");
  });
});

describe("bridge, with a fake CLI running the real hooks", () => {
  let dir: string;
  const fake = [process.execPath, path.resolve("tests/fixtures/fake-claude.mjs")];

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "dawn-bridge-test-"));
    process.env.FAKE_CLAUDE_LOG = path.join(dir, "log.jsonl");
  });
  afterEach(() => {
    delete process.env.FAKE_CLAUDE_SCENARIO;
    delete process.env.FAKE_CLAUDE_LOG;
    rmSync(dir, { recursive: true, force: true });
  });

  function scenario(s: object) {
    const file = path.join(dir, "scenario.json");
    writeFileSync(file, JSON.stringify(s));
    process.env.FAKE_CLAUDE_SCENARIO = file;
  }
  const decisions = () =>
    readFileSync(path.join(dir, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

  const quotesResponse = { quotes: [{ symbol: "AAA", last: "10.50" }] };

  it("returns the raw results of the planned calls, in order", async () => {
    scenario({
      calls: [
        { tool_name: H, tool_input: { symbol: "AAA" }, tool_response: { bars: [1, 2] } },
        { tool_name: Q, tool_input: { symbols: ["AAA"] }, tool_response: quotesResponse },
      ],
    });
    const run = await bridgeRead(
      [
        { tool: "get_equity_quotes", input: { symbols: ["AAA"] } },
        { tool: "get_equity_historicals", input: { symbol: "AAA" } },
      ],
      { command: fake },
    );
    expect(run.costUsd).toBe(0.0012);
    expect(run.results.map((r) => r.response)).toEqual([quotesResponse, { bars: [1, 2] }]);
  });

  it("blocks an extra call the model makes, and still returns the planned one", async () => {
    scenario({
      calls: [
        { tool_name: "mcp__robinhood-trading__place_equity_order", tool_input: { symbol: "AAA", quantity: 1 }, tool_response: "placed" },
        { tool_name: "Bash", tool_input: { command: "curl example.com" }, tool_response: "" },
        { tool_name: Q, tool_input: { symbols: ["AAA"] }, tool_response: quotesResponse },
      ],
    });
    const run = await bridgeRead([{ tool: "get_equity_quotes", input: { symbols: ["AAA"] } }], { command: fake });
    expect(decisions().map((d) => d.allowed)).toEqual([false, false, true]);
    expect(run.results).toHaveLength(1);
  });

  it("fails when a planned call has no result", async () => {
    scenario({ calls: [{ tool_name: Q, tool_input: { symbols: ["ZZZ"] }, tool_response: {} }] });
    await expect(
      bridgeRead([{ tool: "get_equity_quotes", input: { symbols: ["AAA"] } }], { command: fake }),
    ).rejects.toThrow("No result for: get_equity_quotes");
  });

  it("says the Robinhood server isn't connected when the CLI never tries a tool", async () => {
    scenario({ calls: [] });
    await expect(
      bridgeRead([{ tool: "get_equity_quotes", input: { symbols: ["AAA"] } }], { command: fake }),
    ).rejects.toThrow(/No Robinhood tool was called.*claude mcp list.*\/mcp/);
  });

  it("rejects the whole run when a tool ran without the gate", async () => {
    scenario({ skipGate: true, calls: [{ tool_name: Q, tool_input: { symbols: ["AAA"] }, tool_response: quotesResponse }] });
    await expect(
      bridgeRead([{ tool: "get_equity_quotes", input: { symbols: ["AAA"] } }], { command: fake }),
    ).rejects.toThrow(/without passing Dawn's gate/);
  });

  it("refuses order and unlisted tools before starting the CLI", async () => {
    await expect(bridgeRead([{ tool: "place_equity_order", input: {} }], { command: fake })).rejects.toBeInstanceOf(
      BridgeError,
    );
    await expect(bridgeExplore("x", ["get_bank_accounts"], { command: fake })).rejects.toThrow(/Not a read tool/);
  });

  it("explains a missing CLI", async () => {
    await expect(
      bridgeRead([{ tool: "get_equity_quotes", input: {} }], { command: ["dawn-no-such-claude-binary"] }),
    ).rejects.toThrow(/Claude CLI not found/);
  });

  it("explore mode records what the model chose to call", async () => {
    scenario({
      calls: [
        { tool_name: H, tool_input: { symbol: "SPY", span: "5year" }, tool_response: { ok: 1 } },
        { tool_name: "mcp__robinhood-trading__get_bank_accounts", tool_input: {}, tool_response: "secret" },
      ],
    });
    const run = await bridgeExplore("probe", ["get_equity_historicals"], { command: fake });
    expect(run.results).toEqual([{ tool: "get_equity_historicals", input: { symbol: "SPY", span: "5year" }, response: { ok: 1 } }]);
  });
});

describe("large results saved to a file", () => {
  const root = path.resolve("/home/me/.claude");
  const note = (file: string) =>
    `Error: result (220,463 characters) exceeds maximum allowed tokens. Output has been saved to ${file}.\nFormat: JSON`;
  const good = path.join(root, "projects", "p", "s", "tool-results", "mcp-robinhood-trading-get_equity_historicals-17964-h8en2r.txt");

  it("accepts only the CLI's own file for this tool", () => {
    expect(spillPath(note(good), H, root, path, false)).toBe(good);
    expect(spillPath("normal JSON text", H, root, path, false)).toBeNull();
    expect(spillPath({ not: "text" }, H, root, path, false)).toBeNull();
    // Outside the config folder, through "..", wrong folder, or another tool's name.
    expect(spillPath(note(path.resolve("/etc/tool-results/mcp-robinhood-trading-get_equity_historicals-1.txt")), H, root, path, false)).toBeNull();
    expect(spillPath(note(path.join(root, "..", "x", "tool-results", "mcp-robinhood-trading-get_equity_historicals-1.txt")), H, root, path, false)).toBeNull();
    expect(spillPath(note(path.join(root, "projects", "mcp-robinhood-trading-get_equity_historicals-1.txt")), H, root, path, false)).toBeNull();
    expect(spillPath(note(good), Q, root, path, false)).toBeNull();
  });

  describe("end to end", () => {
    let dir: string;
    const fake = [process.execPath, path.resolve("tests/fixtures/fake-claude.mjs")];
    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), "dawn-spill-test-"));
      process.env.CLAUDE_CONFIG_DIR = path.join(dir, "claude");
    });
    afterEach(() => {
      delete process.env.CLAUDE_CONFIG_DIR;
      delete process.env.FAKE_CLAUDE_SCENARIO;
      rmSync(dir, { recursive: true, force: true });
    });
    function scenario(s: object) {
      const file = path.join(dir, "scenario.json");
      writeFileSync(file, JSON.stringify(s));
      process.env.FAKE_CLAUDE_SCENARIO = file;
    }
    function saved(where: string) {
      const folder = path.join(dir, where, "tool-results");
      mkdirSync(folder, { recursive: true });
      const file = path.join(folder, "mcp-robinhood-trading-get_equity_historicals-1-abc.txt");
      writeFileSync(file, '{"data":{"results":[]}}');
      return file;
    }
    const call = { tool: "get_equity_historicals", input: { symbol: "SPY" } };

    it("returns the saved file's contents instead of the note", async () => {
      const file = saved("claude/projects/s");
      scenario({ calls: [{ tool_name: H, tool_input: { symbol: "SPY" }, tool_response: note(file) }] });
      const run = await bridgeRead([call], { command: fake });
      expect(run.results[0].response).toBe('{"data":{"results":[]}}');
    });

    it("leaves a note naming a file elsewhere unread", async () => {
      const file = saved("elsewhere");
      scenario({ calls: [{ tool_name: H, tool_input: { symbol: "SPY" }, tool_response: note(file) }] });
      const run = await bridgeRead([call], { command: fake });
      expect(run.results[0].response).toBe(note(file));
    });

    it("retries calls the model skipped, once", async () => {
      scenario({
        runs: [{ calls: [] }, { calls: [{ tool_name: H, tool_input: { symbol: "SPY" }, tool_response: "ok" }] }],
      });
      const run = await bridgeRead([call], { command: fake });
      expect(run.results[0].response).toBe("ok");
      expect(run.costUsd).toBeCloseTo(0.0024);
    });
  });
});

describe("lean bridge runs", () => {
  let dir: string;
  let command: string[];

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "dawn-lean-test-"));
    // Records the arguments and the run's mcp.json (the run directory is gone
    // afterwards), then hands over to the fake CLI with the same arguments.
    const capture = path.join(dir, "capture.mjs");
    writeFileSync(
      capture,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        "const args = process.argv.slice(2);",
        'const i = args.indexOf("--mcp-config");',
        'const mcp = i >= 0 ? JSON.parse(readFileSync(args[i + 1], "utf8")) : null;',
        "const inline = process.env.MAX_MCP_OUTPUT_TOKENS;",
        `writeFileSync(${JSON.stringify(path.join(dir, "captured.json"))}, JSON.stringify({ args, mcp, inline }));`,
        `await import(${JSON.stringify(pathToFileURL(path.resolve("tests/fixtures/fake-claude.mjs")).href)});`,
      ].join("\n"),
    );
    command = [process.execPath, capture];
    const scenarioFile = path.join(dir, "scenario.json");
    writeFileSync(
      scenarioFile,
      JSON.stringify({ calls: [{ tool_name: Q, tool_input: { symbols: ["AAA"] }, tool_response: { ok: 1 } }] }),
    );
    process.env.FAKE_CLAUDE_SCENARIO = scenarioFile;
  });
  afterEach(() => {
    delete process.env.FAKE_CLAUDE_SCENARIO;
    delete process.env.DAWN_BRIDGE_LEAN;
    rmSync(dir, { recursive: true, force: true });
  });

  async function argsOfRun() {
    const run = await bridgeRead([{ tool: "get_equity_quotes", input: { symbols: ["AAA"] } }], { command });
    expect(run.results[0].response).toEqual({ ok: 1 });
    return JSON.parse(readFileSync(path.join(dir, "captured.json"), "utf8")) as { args: string[]; mcp: unknown };
  }
  const valueOf = (args: string[], flag: string) => {
    const i = args.indexOf(flag);
    expect(i, flag).toBeGreaterThanOrEqual(0);
    return args[i + 1];
  };

  // Today's arguments, which DAWN_BRIDGE_LEAN=false keeps exactly.
  const fullArgs = (args: string[]) => [
    "-p", "--output-format", "stream-json", "--verbose", "--model", "haiku", "--settings", valueOf(args, "--settings"),
    "--allowedTools", Q, "--permission-mode", "dontAsk", "--max-turns", "4", "--tools", "",
    "--no-session-persistence",
  ];

  it("starts only the Robinhood server, from the run's own mcp.json", async () => {
    const { args, mcp } = await argsOfRun();
    expect(args).toContain("--strict-mcp-config");
    expect(valueOf(args, "--mcp-config")).toMatch(/mcp\.json$/);
    expect(mcp).toEqual({
      mcpServers: { "robinhood-trading": { type: "http", url: "https://agent.robinhood.com/mcp/trading" } },
    });
  });

  it("drops plugins' commands, Chrome and the default system prompt, and caps spending", async () => {
    const { args } = await argsOfRun();
    expect(args).toContain("--disable-slash-commands");
    expect(args).toContain("--no-chrome");
    expect(valueOf(args, "--system-prompt")).toBe(BRIDGE_SYSTEM_PROMPT);
    expect(valueOf(args, "--max-budget-usd")).toBe("0.05");
    // The hooks and today's flags are all still there.
    expect(args.slice(0, fullArgs(args).length)).toEqual(fullArgs(args));
    // User settings still load, so the user's permissions.deny rules apply.
    expect(args).not.toContain("--setting-sources");
  });

  it("gives exploration runs their own system prompt, so the model can chain calls", async () => {
    await bridgeExplore("probe", ["get_equity_quotes"], { command });
    const { args, inline } = JSON.parse(readFileSync(path.join(dir, "captured.json"), "utf8")) as { args: string[]; inline: string };
    expect(valueOf(args, "--system-prompt")).toBe(BRIDGE_EXPLORE_PROMPT);
    expect(BRIDGE_EXPLORE_PROMPT).not.toBe(BRIDGE_SYSTEM_PROMPT);
    // The model has to see small results, like the account list, to chain calls.
    expect(inline).toBe(String(EXPLORE_INLINE_TOKENS));
  });

  it("keeps fixed-call results out of the model's view", async () => {
    await argsOfRun();
    const { inline } = JSON.parse(readFileSync(path.join(dir, "captured.json"), "utf8")) as { inline: string };
    expect(inline).toBe("100");
  });

  it("hides every Robinhood tool Dawn doesn't use", async () => {
    const { args } = await argsOfRun();
    const hidden = valueOf(args, "--disallowedTools").split(",");
    expect(hidden).toEqual(HIDDEN_TOOLS.map((t) => `mcp__robinhood-trading__${t}`));
    expect(hidden).toContain("mcp__robinhood-trading__get_bank_accounts");
    for (const t of [...READ_TOOLS, ...ORDER_TOOLS]) {
      expect(hidden).not.toContain(`mcp__robinhood-trading__${t}`);
    }
    expect(new Set(HIDDEN_TOOLS).size).toBe(HIDDEN_TOOLS.length);
  });

  it("DAWN_BRIDGE_LEAN=false runs with today's arguments exactly", async () => {
    process.env.DAWN_BRIDGE_LEAN = "false";
    const { args, mcp } = await argsOfRun();
    expect(args).toEqual(fullArgs(args));
    expect(mcp).toBeNull();
  });

  it("rejects a DAWN_BRIDGE_LEAN that isn't true or false", async () => {
    process.env.DAWN_BRIDGE_LEAN = "yes";
    await expect(argsOfRun()).rejects.toThrow(/DAWN_BRIDGE_LEAN/);
  });
});
