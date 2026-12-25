"use client";

import type { WeekCandles } from "@/lib/dashboard/spans";
import { money, signedMoney, signedPercent } from "@/lib/format";
import { DayCandles } from "./DayCandles";
import { weekdayText } from "./DayChart";
import { WEEK_CLOCK } from "./market-clock";

// A symbol's 1W chart: the past 5 trading days, close up. Not to be mixed up
// with Weekly, which draws one candle for each week.

/** The week's change, or why there's nothing to show. */
export function WeekText({ week }: { week: WeekCandles | null }) {
  return (
    <p aria-live="polite" className="text-sm text-muted-foreground" data-testid="week-change">
      {week === null ? (
        "No 15-minute candles saved for the past week yet."
      ) : (
        <>
          <span className="font-medium text-foreground">{signedMoney(week.change.amount)} · {signedPercent(week.change.fraction)}</span>{" "}
          {week.previousClose ? `since the close on ${weekdayText(week.previousClose.day)}` : `since the open on ${weekdayText(week.days[0])}`}
        </>
      )}
    </p>
  );
}

export function WeekChart({ symbol, week }: { symbol: string; week: WeekCandles }) {
  const { days, slots, previousClose } = week;
  const last = slots.flatMap((s) => ("open" in s ? [s] : [])).at(-1);
  const span = days.length === 1 ? `on ${weekdayText(days[0])}` : `from ${weekdayText(days[0])} to ${weekdayText(days[days.length - 1])}`;
  return (
    <>
      <DayCandles slots={slots} base={previousClose?.value ?? null} clock={WEEK_CLOCK} label={`${symbol} 15-minute candles ${span}${last ? `, last close ${money(last.close)}` : ""}`} className="h-[340px]" />
      <p className="text-sm text-muted-foreground">
        Each candle is 15 minutes of market hours, {span}. The newest can be up to about 30 minutes behind.
        {previousClose && ` The dashed line is the close on ${weekdayText(previousClose.day)}, ${money(previousClose.value)}.`}
      </p>
    </>
  );
}
