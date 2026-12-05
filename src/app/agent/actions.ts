"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { assertSession } from "@/lib/security/action-guard";
import { db } from "@/lib/db";
import { agentConfig } from "@/lib/agent/config";
import { claudeTransport } from "@/lib/agent/cli";
import { runAgent } from "@/lib/agent/run";
export async function requestAgentRun() {
  await assertSession();
  const cfg = agentConfig();
  const run = await runAgent(db, cfg, claudeTransport(cfg.databaseUrl, undefined, cfg.model));
  revalidatePath("/agent"); revalidatePath("/inbox");
  redirect("/agent?run=" + run.id);
}
