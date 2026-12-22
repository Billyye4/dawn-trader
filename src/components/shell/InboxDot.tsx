import { connection } from "next/server";
import { approvalCeilings } from "@/lib/approvals/check";
import { loadWaiting } from "@/lib/approvals/inbox";
import { db } from "@/lib/db";
import { env } from "@/lib/env";

/** The dot on the dock's Inbox icon while a suggestion waits for an answer. */
export async function InboxDot() {
  await connection();
  // On every page, so a problem here must never take the page down with it.
  const count = await loadWaiting(db, approvalCeilings(env), new Date()).then((w) => w.length, () => 0);
  if (count === 0) return null;
  return (
    <span className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-primary" data-testid="inbox-dot">
      <span className="sr-only">{count} waiting for your answer</span>
    </span>
  );
}
