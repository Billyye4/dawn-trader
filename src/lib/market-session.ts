import { closeMinutes, holidayName, isTradingDay, nextTradingDay, OPEN_MINUTES } from "@/lib/market-calendar";
import { etParts } from "@/lib/worker/schedule";

// The session pill in the header. Until session times come from the broker
// (ARCHITECTURE.md, "Trading hours"), this works from the clock and the NYSE
// calendar (market-calendar.ts): it knows regular hours, weekends, holidays
// and early closes, and doesn't claim an extended session is open.

export interface SessionLabel {
  open: boolean;
  text: string;
}

const dayName = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long" });

/** 13:00 as "1:00 PM". */
function clock(minutes: number): string {
  const hour = Math.floor(minutes / 60);
  return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}

export function sessionLabel(now: Date): SessionLabel {
  const { date, weekday, minutes } = etParts(now);
  const trading = isTradingDay(date);
  if (trading && minutes < OPEN_MINUTES) {
    return { open: false, text: "Before the open · regular hours at 9:30 AM ET" };
  }
  if (trading && minutes < closeMinutes(date)) {
    return { open: true, text: `Regular hours · until ${clock(closeMinutes(date))} ET` };
  }
  const next = nextTradingDay(date);
  const opens = `opens ${dayName.format(new Date(`${next}T12:00:00Z`))} 9:30 AM ET`;
  const holiday = holidayName(date);
  if (holiday) return { open: false, text: `Closed for ${holiday} · ${opens}` };
  if (weekday === 0 || weekday >= 5) return { open: false, text: `Weekend · ${opens}` };
  const tomorrow = etParts(new Date(Date.parse(`${date}T12:00:00Z`) + 86_400_000)).date;
  return { open: false, text: `After the close · ${next === tomorrow ? "opens tomorrow 9:30 AM ET" : opens}` };
}
