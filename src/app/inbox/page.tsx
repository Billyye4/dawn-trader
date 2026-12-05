import type { Metadata } from "next";
import { Placeholder } from "@/components/screen";

export const metadata: Metadata = { title: "Inbox · Dawn" };

export default function InboxPage() {
  return (
    <Placeholder title="Inbox" phase="phase 4">
      <p>
        The agent&apos;s proposals land here: its thesis and risks, the computed order, the checklist with every
        rule, the backtest range, and the time left before each one expires.
      </p>
      <p>In phase 4 they are suggestions only. Approving one to send an order comes in phase 5.</p>
    </Placeholder>
  );
}
