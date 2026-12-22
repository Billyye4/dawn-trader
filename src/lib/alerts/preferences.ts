import type { PrismaClient } from "@/generated/prisma/client";
import { OPTIONAL_KINDS, type OptionalKind } from "./kinds";

export interface Preference {
  on: boolean;
  /** When it was last switched; events from before it was turned on don't alert. */
  changedAt: Date | null;
}

/** Which optional alerts are on. They're all on until you turn one off. */
export async function loadPreferences(db: PrismaClient): Promise<Record<OptionalKind, Preference>> {
  const rows = new Map((await db.alertPreference.findMany()).map((r) => [r.kind, r]));
  return Object.fromEntries(
    OPTIONAL_KINDS.map((kind) => [kind, { on: rows.get(kind)?.on ?? true, changedAt: rows.get(kind)?.changedAt ?? null }]),
  ) as Record<OptionalKind, Preference>;
}

/** Saves the ones that changed and returns how many did. */
export async function savePreferences(db: PrismaClient, wanted: Record<OptionalKind, boolean>, now: Date): Promise<number> {
  const current = await loadPreferences(db);
  const changed = OPTIONAL_KINDS.filter((kind) => current[kind].on !== wanted[kind]);
  await db.$transaction(
    changed.map((kind) =>
      db.alertPreference.upsert({
        where: { kind },
        create: { kind, on: wanted[kind], changedAt: now },
        update: { on: wanted[kind], changedAt: now },
      }),
    ),
  );
  return changed.length;
}
