"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { assertSession } from "@/lib/security/action-guard";
import { runScreen } from "@/lib/screen/run";

export async function refreshScreen() {
  await assertSession();
  const run = await runScreen(db, { asOf: new Date() });
  revalidatePath("/screener");
  redirect("/screener?run=" + run.id);
}
