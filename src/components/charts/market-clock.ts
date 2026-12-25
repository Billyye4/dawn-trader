import { type AutoscaleInfo, type ChartOptions, type DeepPartial, LineStyle, TickMarkType, type Time } from "lightweight-charts";
import { money } from "@/lib/format";

// What the charts of one day, or a few, share. Times arrive already in market
// time (clock.ts), so they're formatted as UTC here.

const clock = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit" });
const dayAndClock = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });

const when = (time: Time) => (typeof time === "number" ? `${dayAndClock.format(time * 1000)} ET` : day.format(new Date(`${time}T00:00:00Z`)));

export const MARKET_CLOCK: DeepPartial<ChartOptions> = {
  localization: { timeFormatter: when, priceFormatter: money },
  timeScale: {
    timeVisible: true,
    // Null leaves days, months and years to the library.
    tickMarkFormatter: (time: Time, type: TickMarkType) => (typeof time === "number" && type === TickMarkType.Time ? clock.format(time * 1000) : null),
  },
  // Everything is always in view, so a swipe or the wheel moves the page.
  handleScroll: false,
  handleScale: false,
};

const dayMark = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", day: "numeric" });

/** The same for a week: the axis names each day where it starts, "Mon 21", and leaves out the hours. */
export const WEEK_CLOCK: DeepPartial<ChartOptions> = {
  ...MARKET_CLOCK,
  timeScale: {
    timeVisible: true,
    tickMarkFormatter: (time: Time, type: TickMarkType) => {
      if (typeof time !== "number") return null;
      if (type === TickMarkType.Time) return "";
      const parts = dayMark.formatToParts(time * 1000);
      return `${parts.find((p) => p.type === "weekday")!.value} ${parts.find((p) => p.type === "day")!.value}`;
    },
  },
};

/** Keeps a value in view when the prices have moved away from it. */
export const keepInView = (value: number) => (own: () => AutoscaleInfo | null): AutoscaleInfo | null => {
  const info = own();
  if (!info?.priceRange) return null;
  const { minValue, maxValue } = info.priceRange;
  return { ...info, priceRange: { minValue: Math.min(minValue, value), maxValue: Math.max(maxValue, value) } };
};

/** The dashed line at the previous close. Its color comes with the theme. */
export const dashedAt = (price: number) => ({ price, lineWidth: 1 as const, lineStyle: LineStyle.LargeDashed, axisLabelVisible: false });
