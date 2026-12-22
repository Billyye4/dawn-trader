import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { Ceilings } from "@/lib/checklist/limits";
import { checkApproval, isPractice, type ApprovalCheck } from "./check";
import { expiresAt, LONGEST_WAIT_MS } from "./expiry";
import { openApprovals } from "./store";

// Where each suggestion belongs in the inbox, worked out from the stored
// answers and the clock every time it's read. Nothing marks a suggestion
// expired, so a stopped worker can't leave an old one waiting.

export type PickState =
  | "waiting" // can be approved now
  | "blocked" // gated, but the checklist stops it now
  | "practice" // research pick, waiting for your practice answer
  | "approved" // could still be sent
  | "ordering" // sent, and not finished yet
  | "ordered" // sent, and finished: filled, cancelled or refused
  | "stopped" // approved, then the kill switch ended it
  | "withdrawn"
  | "rejected"
  | "practised"
  | "expired"
  | "lapsed"; // approved, but expired before it was sent

export type Tab = "waiting" | "blocked" | "history";
export const TABS: readonly Tab[] = ["waiting", "blocked", "history"];
export const isTab = (s: unknown): s is Tab => TABS.includes(s as Tab);

export const tabOf = (state: PickState): Tab =>
  state === "waiting" || state === "practice" || state === "approved" || state === "ordering" ? "waiting" : state === "blocked" ? "blocked" : "history";

const include = {
  scores: { orderBy: { horizonDays: "asc" } }, run: true, approval: true, practice: true, order: true,
} satisfies Prisma.SuggestionInclude;
export type InboxPick = Prisma.SuggestionGetPayload<{ include: typeof include }>;

export interface InboxItem {
  pick: InboxPick;
  state: PickState;
  expiresAt: Date;
  /** The live check, for a gated pick you haven't answered yet. */
  check: ApprovalCheck | null;
  /** Why an approved order hasn't been sent, from the last try. */
  notSent: string | null;
}

/** The agent's suggestions, newest first. */
export async function loadInbox(db: PrismaClient, ceilings: Ceilings | null, now: Date, since?: Date): Promise<InboxItem[]> {
  const [picks, open] = await Promise.all([
    db.suggestion.findMany({ where: { source: "agent", ...(since ? { createdAt: { gte: since } } : {}) }, orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: 100, include }),
    openApprovals(db, now),
  ]);
  const live = new Set(open.map((o) => o.suggestionId));
  const unsent = picks.filter((p) => p.approval?.decision === "approved" && !p.order);
  const reasons = await db.riskEvent.findMany({ where: { suggestionId: { in: unsent.map((p) => p.id) } }, orderBy: { id: "asc" } });
  const items: InboxItem[] = [];
  for (const pick of picks) {
    const until = expiresAt(pick.createdAt);
    const over = now >= until;
    const item = (state: PickState, check: ApprovalCheck | null = null) => items.push({
      pick, state, expiresAt: until, check,
      // A reason from before you approved is about an approval that was refused.
      notSent: !pick.approval ? null : reasons.findLast((r) => r.suggestionId === pick.id && r.ts >= pick.approval!.decidedAt)?.detail ?? null,
    });
    if (pick.practice) item("practised");
    else if (pick.order) item(pick.order.finishedAt ? "ordered" : "ordering");
    else if (pick.approval) {
      const a = pick.approval;
      item(a.decision !== "approved" ? "rejected" : a.withdrawnAt ? "withdrawn" : live.has(pick.id) ? "approved" : over ? "lapsed" : "stopped");
    } else if (over) item("expired");
    else if (isPractice(pick)) item("practice");
    else {
      const check = await checkApproval(db, pick, open, ceilings, now);
      item(check.ok ? "waiting" : "blocked", check);
    }
  }
  return items;
}

/** The suggestions that need an answer, for Today, the dock and the alert. */
export async function loadWaiting(db: PrismaClient, ceilings: Ceilings | null, now: Date): Promise<InboxItem[]> {
  const items = await loadInbox(db, ceilings, now, new Date(now.getTime() - LONGEST_WAIT_MS));
  return items.filter((i) => i.state === "waiting" || i.state === "practice");
}
