import type { Metadata } from "next";
import { Placeholder } from "@/components/screen";

export const metadata: Metadata = { title: "Stats · Dawn" };

export default function StatsPage() {
  return (
    <Placeholder title="Stats" phase="phase 5">
      <p>
        Performance once trades exist: account value against SPY, return, win rate, drawdown, and P/L after
        Claude costs. Tax estimates follow in phase 6.
      </p>
    </Placeholder>
  );
}
