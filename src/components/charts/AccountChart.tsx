"use client";

import { useState } from "react";
import { ACCOUNT_SPANS, type AccountSpan, type AccountSpanLabel } from "@/lib/dashboard/spans";
import { money, signedMoney } from "@/lib/format";
import { Choice } from "./Choice";
import { ClockLine } from "./ClockLine";

// The account value on Today, over the span you pick.

export function AccountChart({ spans }: { spans: AccountSpan[] }) {
  const [picked, setPicked] = useState<AccountSpanLabel>("1M");
  const { points, change, over } = spans.find((s) => s.label === picked)!;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p aria-live="polite" className="text-sm text-muted-foreground" data-testid="account-span">
          {change === null ? "Not enough readings for this span yet." : <><span className="font-medium text-foreground">{signedMoney(change)}</span> {over}, including any money you moved in or out</>}
        </p>
        <Choice label="Account chart span" options={ACCOUNT_SPANS} value={picked} onChange={setPicked} />
      </div>
      {change !== null && <ClockLine key={picked} points={points} label={`Account value ${over}, from ${money(points[0].value)} to ${money(points[points.length - 1].value)}`} className="h-[220px]" />}
    </div>
  );
}
