import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  assertSession: vi.fn(), runScreen: vi.fn(), revalidatePath: vi.fn(),
  redirect: vi.fn((url: string) => { throw new Error("redirect:" + url); }),
}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/security/action-guard", () => ({ assertSession: mocks.assertSession }));
vi.mock("@/lib/screen/run", () => ({ runScreen: mocks.runScreen }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
import { refreshScreen } from "@/app/screener/actions";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.assertSession.mockResolvedValue(undefined);
  mocks.runScreen.mockResolvedValue({ id: 42 });
});
describe("running a screen from any selected history", () => {
  it("navigates to the exact computed run rather than retaining the old query", async () => {
    await expect(refreshScreen()).rejects.toThrow("redirect:/screener?run=42");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/screener");
    expect(mocks.redirect).toHaveBeenCalledWith("/screener?run=42");
  });
  it("also navigates to an older run when its cached snapshot is reused", async () => {
    mocks.runScreen.mockResolvedValueOnce({ id: 1 });
    await expect(refreshScreen()).rejects.toThrow("redirect:/screener?run=1");
  });
  it("does not run or navigate when the session check fails", async () => {
    mocks.assertSession.mockRejectedValueOnce(new Error("expired session"));
    await expect(refreshScreen()).rejects.toThrow("expired session");
    expect(mocks.runScreen).not.toHaveBeenCalled();
    expect(mocks.redirect).not.toHaveBeenCalled();
  });
});
