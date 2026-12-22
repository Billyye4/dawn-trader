import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class SessionError extends Error {}
  return { SessionError, assertSession: vi.fn(), refresh: vi.fn(), get: vi.fn(), set: vi.fn(), host: { value: "127.0.0.1:3000" as string | null } };
});
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/security/action-guard", () => ({ assertSession: mocks.assertSession, SessionError: mocks.SessionError }));
vi.mock("next/cache", () => ({ refresh: mocks.refresh }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: mocks.get, set: mocks.set }),
  headers: async () => ({ get: (name: string) => (name === "host" ? mocks.host.value : null) }),
}));
import { savePretendAmount } from "@/app/settings/actions";
import { DEFAULT_PRETEND_CENTS, pretendFromCookie, pretendInput, pretendLabel } from "@/lib/agent/pretend-amount";
import { pretendCookieName, readPretendCents } from "@/lib/agent/pretend-cookie";
import { sessionCookieName } from "@/lib/security/request-check";

const form = (amount?: string) => {
  const f = new FormData();
  if (amount !== undefined) f.set("amount", amount);
  return f;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.assertSession.mockResolvedValue(undefined);
  mocks.host.value = "127.0.0.1:3000";
});

describe("the pretend amount", () => {
  it.each([["1", 100], ["100", 10_000], [" 250 ", 25_000], ["12.5", 1_250], ["99.99", 9_999], ["10000", 1_000_000]])("accepts %s", (typed, cents) => {
    expect(pretendInput.parse(typed)).toBe(cents);
  });

  it.each(["", "0", "0.99", "10000.01", "99999", "100000", "-5", "1e3", "abc", "$100", "1,000", "1.234", "NaN", "Infinity"])("refuses %j", (typed) => {
    expect(pretendInput.safeParse(typed).success).toBe(false);
  });

  it.each([["100", 100], ["10000", 10_000], ["1000000", 1_000_000]])("reads the cookie %s", (v, cents) => expect(pretendFromCookie(v)).toBe(cents));

  it.each([undefined, "", "99", "1000001", "-10000", "1e6", "100.5", "0x64", " 100", "0100", "abc", "<script>", "9".repeat(400)])("falls back to $100 for the cookie %j", (v) => {
    expect(pretendFromCookie(v)).toBe(DEFAULT_PRETEND_CENTS);
  });

  it("is labelled without needless cents", () => {
    expect([10_000, 1_250, 1_000_000, 100].map(pretendLabel)).toEqual(["$100", "$12.50", "$10,000", "$1"]);
  });
});

describe("the cookie", () => {
  it("is named for the port, so the demo and the real dashboard don't share it", () => {
    expect(pretendCookieName("127.0.0.1:3000")).toBe("dawn_pretend_3000");
    expect(pretendCookieName("127.0.0.1:3001")).toBe("dawn_pretend_3001");
    expect(pretendCookieName("localhost")).toBe("dawn_pretend_80");
    expect(pretendCookieName(null)).toBe("dawn_pretend_80");
    expect(pretendCookieName("127.0.0.1:3000")).not.toBe(sessionCookieName("127.0.0.1:3000"));
  });

  it("is read for the port being served", async () => {
    mocks.get.mockImplementation((name: string) => (name === "dawn_pretend_3001" ? { value: "2500" } : undefined));
    expect(await readPretendCents()).toBe(DEFAULT_PRETEND_CENTS);
    mocks.host.value = "127.0.0.1:3001";
    expect(await readPretendCents()).toBe(2_500);
  });
});

describe("saving it from Settings", () => {
  it("saves cents in a cookie scripts can't read, and refreshes", async () => {
    expect(await savePretendAmount(null, form("250"))).toEqual({ ok: true, message: "Saved: $250 per pick." });
    expect(mocks.set).toHaveBeenCalledTimes(1);
    expect(mocks.set).toHaveBeenCalledWith("dawn_pretend_3000", "25000", { httpOnly: true, sameSite: "strict", path: "/", maxAge: 31_536_000 });
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it.each([["0.50", "Use $1 to $10,000."], ["20000", "Use $1 to $10,000."], ["lots", "Enter an amount in dollars, like 100."], [undefined, "Enter an amount in dollars, like 100."]])("saves nothing for %s", async (typed, message) => {
    expect(await savePretendAmount(null, form(typed))).toEqual({ ok: false, message });
    expect(mocks.set).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("saves nothing without a valid session, even for a valid amount", async () => {
    mocks.assertSession.mockRejectedValueOnce(new mocks.SessionError("Your session has expired."));
    expect(await savePretendAmount(null, form("250"))).toEqual({ ok: false, message: "Your session has expired." });
    expect(mocks.set).not.toHaveBeenCalled();
  });
});
