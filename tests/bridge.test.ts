import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decide, jsonEqual, safeId, spillPath } from "../agent/hooks/core.mjs";
import { bridgeExplore, bridgeRead, BridgeError } from "@/lib/broker/cli-bridge";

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
