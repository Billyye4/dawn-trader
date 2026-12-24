import { connection } from "next/server";
import { db } from "@/lib/db";
import { loadDawnUse, loadPlanLimits } from "@/lib/dashboard/claude-use";
import { PlanUsageView } from "./PlanUsageView";

// How much of your Claude plan is used, on every page. The numbers come from the
// Claude runs Dawn makes anyway, so showing them costs nothing. The header
// refreshes itself every minute (KillSwitchButton).

export async function PlanUsage() {
  // Read on every request: it changes as Claude is used.
  await connection();
  const now = new Date();
  const [limits, dawn] = await Promise.all([loadPlanLimits(db, now), loadDawnUse(db, now)]);
  return <PlanUsageView limits={limits} dawn={dawn} now={now} />;
}
