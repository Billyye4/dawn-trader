import { describe, expect, it } from "vitest";
import { buildManagedSettings, checkManagedLock } from "@/lib/broker/managed-lock";
import { BANKING_TOOLS, HIDDEN_TOOLS, LOCKED_TOOLS, ORDER_TOOLS, OTHER_WRITE_TOOLS, READ_TOOLS, UNUSED_READ_TOOLS } from "@/lib/broker/tools";

const name = (t: string) => `mcp__robinhood-trading__${t}`;

describe("tool lists", () => {
  it("hides exactly the unused reads plus the locked tools", () => {
    expect(HIDDEN_TOOLS).toEqual([...UNUSED_READ_TOOLS, ...BANKING_TOOLS, ...OTHER_WRITE_TOOLS]);
  });

  it("never locks a tool Dawn calls", () => {
    for (const t of [...READ_TOOLS, ...ORDER_TOOLS]) expect(LOCKED_TOOLS).not.toContain(t);
  });

  it("locks every write except equity orders, and the banking reads", () => {
    expect(LOCKED_TOOLS).toEqual(expect.arrayContaining(["place_option_order", "place_crypto_order", "get_bank_accounts", "decline_trade_approval"]));
    expect(LOCKED_TOOLS.filter((t) => t.startsWith("get_"))).toEqual([...BANKING_TOOLS]);
  });

  it("reads the trade approval setting but never decides approvals", () => {
    expect(READ_TOOLS).toContain("get_trade_approval_setting");
    expect(LOCKED_TOOLS).toContain("decline_trade_approval");
  });
});

describe("managed-settings lock", () => {
  it("builds a deny list of full tool names that checks as ok", () => {
    const settings = buildManagedSettings();
    expect(settings.permissions.deny).toEqual(LOCKED_TOOLS.map(name));
    const text = JSON.stringify(settings, null, 2);
    expect(JSON.parse(text)).toEqual(settings);
    expect(checkManagedLock(text)).toEqual({ state: "ok", locked: LOCKED_TOOLS.length, missing: [], blocksDawn: [] });
  });

  it("reports a missing file", () => {
    expect(checkManagedLock(null)).toEqual({ state: "missing" });
  });

  it("reports a file Claude Code couldn't parse", () => {
    expect(checkManagedLock("{ permissions: ").state).toBe("invalid");
    expect(checkManagedLock("[]").state).toBe("invalid");
  });

  it("reports locked tools the file no longer denies", () => {
    const deny = LOCKED_TOOLS.slice(1).map(name);
    const check = checkManagedLock(JSON.stringify({ permissions: { deny } }));
    expect(check).toMatchObject({ state: "outdated", locked: LOCKED_TOOLS.length - 1, missing: [LOCKED_TOOLS[0]] });
  });

  it("flags a file that would block Dawn's own tools", () => {
    const deny = [...LOCKED_TOOLS.map(name), name("get_equity_quotes"), name("place_equity_order")];
    expect(checkManagedLock(JSON.stringify({ permissions: { deny } }))).toMatchObject({
      state: "outdated",
      blocksDawn: ["get_equity_quotes", "place_equity_order"],
    });
    const whole = checkManagedLock(JSON.stringify({ permissions: { deny: [...LOCKED_TOOLS.map(name), "mcp__robinhood-trading"] } }));
    expect(whole).toMatchObject({ state: "outdated", blocksDawn: ["every tool on the server"] });
  });

  it("ignores other keys and other servers' rules", () => {
    const text = JSON.stringify({ model: "haiku", permissions: { deny: [...LOCKED_TOOLS.map(name), "mcp__other__thing", "Bash(rm:*)"] } });
    expect(checkManagedLock(text).state).toBe("ok");
  });
});
