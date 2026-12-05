"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { assertSession } from "@/lib/security/action-guard";
import { runScreen } from "@/lib/screen/run";

export async function refreshScreen() {
  await assertSession();
  await runScreen(db, { asOf: new Date() });
  revalidatePath("/screener");
}
