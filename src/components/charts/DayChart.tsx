"use client";

import type { DayLine, DaySlot } from "@/lib/dashboard/spans";
import { money, signedMoney, signedPercent } from "@/lib/format";
import { ClockLine } from "./ClockLine";
import { DayCandles } from "./DayCandles";

// A symbol's 1D chart: candles when the day has them, otherwise the line.

export const DAY_KINDS = ["Candles", "Line"] as const;
export type DayKind = (typeof DAY_KINDS)[number];

const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
export const weekdayText = (time: string) => weekday.format(new Date(`${time}T00:00:00Z`));

/** The day's change, or why there's nothing to show. */
export function DayText({ day, slots }: { day: DayLine | null; slots: readonly DaySlot[] }) {
  return (
    <p aria-live="polite" className="text-sm text-muted-foreground" data-testid="day-change">
      {!day || (day.points.length < 2 && slots.length === 0) ? (
        "Not enough prices saved for a day's line yet."
      ) : day.change ? (
        <><span className="font-medium text-foreground">{signedMoney(day.change.amount)} · {signedPercent(day.change.fraction)}</span> on {weekdayText(day.day)}</>
      ) : (
        weekdayText(day.day)
      )}
    </p>
  );
}

export function DayChart({ symbol, day, slots, kind }: { symbol: string; day: DayLine; slots: readonly DaySlot[]; kind: DayKind }) {
  const candles = slots.flatMap((s) => ("open" in s ? [s] : []));
  const dashed = day.previousClose !== null && ` The dashed line is the previous close, ${money(day.previousClose)}.`;
  if (candles.length > 0 && kind === "Candles") {
    return (
      <>
        <DayCandles
          slots={slots}
          base={day.previousClose}
          label={`${symbol} 15-minute candles on ${weekdayText(day.day)}, from ${money(candles[0].open)} to ${money(candles[candles.length - 1].close)}`}
          className="h-[340px]"
        />
        <p className="text-sm text-muted-foreground">
          Each candle is 15 minutes of market hours, and the newest can be up to about 30 minutes behind. Line also covers pre-market and after-hours.{dashed}
        </p>
      </>
    );
  }
  if (day.points.length < 2) {
    // With no candles either, the text above the chart already says so.
    return candles.length > 0 && <p className="text-sm text-muted-foreground">Not enough prices saved for a day&apos;s line yet.</p>;
  }
  return (
    <>
      <ClockLine
        points={day.points}
        base={day.previousClose}
        label={`${symbol} price on ${weekdayText(day.day)}, from ${money(day.points[0].value)} to ${money(day.points[day.points.length - 1].value)}`}
        className="h-[340px]"
      />
      <p className="text-sm text-muted-foreground">
        {candles.length === 0 && "No 15-minute candles saved for this day. The first one comes 15 to 30 minutes after the market opens, so here's the line. "}
        From the prices Dawn saves, about every 15 minutes in market hours.{dashed}
      </p>
    </>
  );
}
