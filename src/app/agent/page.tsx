import type { Metadata } from "next";
import { Placeholder } from "@/components/screen";

export const metadata: Metadata = { title: "Agent · Dawn" };

export default function AgentPage() {
  return (
    <Placeholder title="Agent" phase="phase 4">
      <p>
        Agent runs with their cost and output, this month&apos;s Claude spend against the budget, and the
        agent&apos;s picks scored against top-score and random baselines.
      </p>
      <p>Today already shows this month&apos;s spend on market data.</p>
    </Placeholder>
  );
}
