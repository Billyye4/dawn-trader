import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class SessionError extends Error {}
  return { SessionError, assertSession: vi.fn(), acknowledgeOrders: vi.fn(), refresh: vi.fn() };
});
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/security/action-guard", () => ({ assertSession: mocks.assertSession, SessionError: mocks.SessionError }));
vi.mock("@/lib/dashboard/orders", () => ({ acknowledgeOrders: mocks.acknowledgeOrders }));
vi.mock("next/cache", () => ({ refresh: mocks.refresh }));
import { acknowledgeUnexpectedOrders } from "@/app/actions";

function form(ids: string[]): FormData {
  const f = new FormData();
  for (const id of ids) f.append("id", id);
  return f;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.assertSession.mockResolvedValue(undefined);
  mocks.acknowledgeOrders.mockResolvedValue(2);
});

describe("marking unexpected orders seen", () => {
  it("marks the given orders and refreshes the page", async () => {
    const result = await acknowledgeUnexpectedOrders(null, form(["3", "7"]));
    expect(result).toEqual({ ok: true, message: "Marked 2 as seen." });
    expect(mocks.acknowledgeOrders).toHaveBeenCalledWith({}, [3, 7], expect.any(Date));
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("says so when they were already marked", async () => {
    mocks.acknowledgeOrders.mockResolvedValueOnce(0);
    expect(await acknowledgeUnexpectedOrders(null, form(["3"]))).toEqual({ ok: true, message: "Already marked as seen." });
  });

  it("refuses without a valid session, before touching the database", async () => {
    mocks.assertSession.mockRejectedValueOnce(new mocks.SessionError("Your session has expired."));
    expect(await acknowledgeUnexpectedOrders(null, form(["3"]))).toEqual({ ok: false, message: "Your session has expired." });
    expect(mocks.acknowledgeOrders).not.toHaveBeenCalled();
  });

  it("rethrows errors that aren't about the session", async () => {
    mocks.assertSession.mockRejectedValueOnce(new Error("boom"));
    await expect(acknowledgeUnexpectedOrders(null, form(["3"]))).rejects.toThrow("boom");
    expect(mocks.acknowledgeOrders).not.toHaveBeenCalled();
  });

  it.each([
    ["no ids", []],
    ["a non-number", ["abc"]],
    ["a negative id", ["-1"]],
    ["a fraction", ["1.5"]],
    ["zero", ["0"]],
    ["more than 50 ids", Array.from({ length: 51 }, (_, i) => String(i + 1))],
  ])("rejects %s without touching the database", async (_name, ids) => {
    const result = await acknowledgeUnexpectedOrders(null, form(ids));
    expect(result).toEqual({ ok: false, message: "Nothing to mark as seen. Reload the page and try again." });
    expect(mocks.acknowledgeOrders).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});
