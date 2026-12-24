import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { DawnLogo } from "@/components/DawnLogo";
import { db } from "@/lib/db";
import { etWhen } from "@/lib/format";
import { env } from "@/lib/env";
import { canSendOrders } from "@/lib/execution/make-broker";
import { exitsText, readKillSwitch, SOURCE_TEXT } from "@/lib/kill-switch";
import { KillSwitchButton } from "./KillSwitchButton";
import { PlanUsage } from "./PlanUsage";
import { SessionPill } from "./SessionPill";

// The header on every screen (docs/DESIGN.md, "Layout"): logo, session,
// auto-trading status, Claude plan usage, and the kill switch.

export function Header() {
  return (
    <header className="relative mx-auto flex w-full max-w-[1120px] flex-wrap items-center gap-x-3.5 gap-y-2.5 px-5 pt-5 sm:px-8">
      <Link
        href="/"
        aria-label="Dawn, Today"
        className="mr-1.5 inline-flex items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <DawnLogo size={28} wordmark />
      </Link>
      <SessionPill />
      <Link
        href="/settings"
        className="inline-flex min-h-8 items-center rounded-full bg-card px-3 text-sm text-foreground/85 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      >
        Auto-trading off
      </Link>
      <span className="flex-1" />
      <Suspense fallback={<span className="h-11" />}>
        <PlanUsage />
      </Suspense>
      <Suspense fallback={<span className="size-11" />}>
        <KillSwitch />
      </Suspense>
    </header>
  );
}

async function KillSwitch() {
  // Read on every request: it can change at any moment.
  await connection();
  const s = await readKillSwitch(db);
  const canSell = canSendOrders(env);
  const detail = s.on && s.source ? `${s.since ? `Since ${etWhen(s.since, new Date())}. ` : ""}${SOURCE_TEXT[s.source]}` : null;
  return <KillSwitchButton on={s.on} halted={s.exitsHalted} canSell={canSell} detail={detail} exits={exitsText(s, canSell)} />;
}
