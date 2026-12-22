"use client";

import { useActionState } from "react";
import { OctagonAlert } from "lucide-react";
import { acknowledgeUnexpectedOrders } from "./actions";

// The red alert on Today for orders in the agentic account that Dawn didn't
// place (docs/research/unattended-orders.md). It stays until you mark them seen.

export interface AlertOrder {
  id: number;
  symbol: string;
  side: string;
  quantity: number | null;
  state: string;
  when: string;
  /** Who placed it, in words. */
  by: string;
}

export function UnexpectedOrdersAlert({ total, orders }: { total: number; orders: AlertOrder[] }) {
  const [state, action, pending] = useActionState(acknowledgeUnexpectedOrders, null);
  const more = total - orders.length;
  return (
    <section
      role="alert"
      aria-labelledby="unexpected-orders"
      className="flex flex-col gap-3 rounded-[22px] border border-loss/40 bg-loss/10 px-5 py-4"
    >
      <div className="flex items-start gap-3">
        <OctagonAlert aria-hidden="true" className="mt-0.5 size-[18px] shrink-0 text-loss" />
        <div className="flex flex-col gap-1">
          <h2 id="unexpected-orders" className="font-medium">
            {total === 1 ? "An order Dawn didn't place" : `${total} orders Dawn didn't place`}
          </h2>
          <p className="text-sm text-muted-foreground">
            Dawn has no record of sending {total === 1 ? "it" : "them"}, and you don&apos;t trade by hand in this account. If
            you don&apos;t recognize {total === 1 ? "it" : "them"}, disconnect the agent in the Robinhood app first, then follow
            &ldquo;If something looks wrong&rdquo; in the README. The kill switch can&apos;t be turned off until you mark{" "}
            {total === 1 ? "it" : "them"} as seen.
          </p>
        </div>
      </div>
      <ul className="flex flex-col gap-1 pl-[30px] text-sm">
        {orders.map((o) => (
          <li key={o.id}>
            <span className="font-medium">
              {o.side === "buy" ? "Buy" : "Sell"} {o.quantity ?? "a dollar amount of"} {o.symbol}
            </span>
            <span className="text-muted-foreground">
              {" "}
              · {o.state} · {o.when} · {o.by}
            </span>
          </li>
        ))}
        {more > 0 && <li className="text-muted-foreground">and {more} more</li>}
      </ul>
      <form action={action} className="flex flex-wrap items-center gap-3 pl-[30px]">
        {orders.map((o) => (
          <input key={o.id} type="hidden" name="id" value={o.id} />
        ))}
        <button
          type="submit"
          disabled={pending}
          className="h-9 rounded-full border border-input bg-background px-4 text-sm font-medium hover:bg-accent disabled:opacity-60"
        >
          {pending ? "Saving…" : orders.length === 1 ? "I've checked it, mark as seen" : "I've checked them, mark as seen"}
        </button>
        {state && (
          <span role="status" className={`text-sm ${state.ok ? "text-muted-foreground" : "text-loss"}`}>
            {state.message}
          </span>
        )}
      </form>
    </section>
  );
}
