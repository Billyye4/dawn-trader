import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class SessionError extends Error {}
  return { SessionError, assertSession: vi.fn(), setReserve: vi.fn(), refresh: vi.fn() };
});
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/security/action-guard", () => ({ assertSession: mocks.assertSession, SessionError: mocks.SessionError }));
vi.mock("@/lib/reserve", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/reserve")>()),
  setReserve: mocks.setReserve,
}));
vi.mock("next/cache", () => ({ refresh: mocks.refresh }));
import { saveReserve } from "@/app/settings/actions";

function form(values: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.assertSession.mockResolvedValue(undefined);
  mocks.setReserve.mockResolvedValue(true);
});

describe("saving the cash reserve", () => {
  it("saves a valid reserve in cents and refreshes the page", async () => {
    const result = await saveReserve(null, form({ amount: "100", dueDay: "20", remindDays: "3" }));
    expect(result).toEqual({ ok: true, message: "Saved: $100.00 reserved, due on day 20 of each month." });
    expect(mocks.setReserve).toHaveBeenCalledWith({}, { amountCents: 10000, dueDay: 20, remindDays: 3 });
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("rejects out-of-range input without saving", async () => {
    const result = await saveReserve(null, form({ amount: "20", dueDay: "40", remindDays: "3" }));
    expect(result).toEqual({ ok: false, message: "Pick a day from 1 to 31." });
    expect(mocks.setReserve).not.toHaveBeenCalled();
  });

  it("refuses without a valid session", async () => {
    mocks.assertSession.mockRejectedValueOnce(new mocks.SessionError("Your session has expired."));
    const result = await saveReserve(null, form({ amount: "20", dueDay: "20", remindDays: "3" }));
    expect(result).toEqual({ ok: false, message: "Your session has expired." });
    expect(mocks.setReserve).not.toHaveBeenCalled();
  });
});
