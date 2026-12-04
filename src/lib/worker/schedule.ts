// When each ingest job is due. Pure functions of the clock and the last run
// times, so the rules are testable without waiting.
//
// Placeholder hours until session times come from the broker (ARCHITECTURE.md,
// "Trading hours"): quotes and the portfolio refresh from Sunday 8 PM ET to
// Friday 8 PM ET, which covers Robinhood's overnight, pre-market, regular, and
// after-hours sessions; more often in regular hours, less often outside them.
// Daily bars refresh once after each weekday's close.
// Holidays aren't modeled; a run on a holiday is harmless.

export type JobKind = "bars" | "quotes" | "portfolio";

export interface ScheduleConfig {
  /** Refresh intervals during regular hours (9:30 AM to 4 PM ET, weekdays). */
  quotesEveryMin: number;
  portfolioEveryMin: number;
  /** Refresh intervals in the extended and overnight sessions. Each refresh costs a little Claude usage. */
  quotesOffHoursEveryMin: number;
  portfolioOffHoursEveryMin: number;
  /** ET wall time after which the day's bar is final, in minutes after midnight. */
  barsAfterEtMin: number;
}

export const DEFAULT_SCHEDULE: ScheduleConfig = {
  quotesEveryMin: 5,
  portfolioEveryMin: 15,
  quotesOffHoursEveryMin: 30,
  portfolioOffHoursEveryMin: 60,
  barsAfterEtMin: 16 * 60 + 30,
};

/** Whether this moment is in the regular session (holidays aren't modeled). */
export function inRegularHours(now: Date): boolean {
  const { weekday, minutes } = etParts(now);
  return weekday >= 1 && weekday <= 5 && minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}

const ET = "America/New_York";
const MIN = 60_000;

const etFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: ET,
  weekday: "short",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** The ET calendar date, weekday (0 = Sunday), and minutes after midnight. */
export function etParts(d: Date): { date: string; weekday: number; minutes: number } {
  const parts = Object.fromEntries(etFormat.formatToParts(d).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: WEEKDAYS.indexOf(parts.weekday),
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

/** The UTC instant of an ET wall time on an ET date, handling daylight saving. */
export function etToUtc(date: string, minutes: number): Date {
  const [y, m, d] = date.split("-").map(Number);
  for (const offsetHours of [4, 5]) {
    const guess = new Date(Date.UTC(y, m - 1, d, 0, minutes + offsetHours * 60));
    const back = etParts(guess);
    if (back.date === date && back.minutes === minutes) return guess;
  }
  throw new Error(`No ET instant for ${date} at minute ${minutes}`);
}

/** Whether quotes and the portfolio should refresh at this moment. */
export function inRefreshWindow(now: Date): boolean {
  const { weekday, minutes } = etParts(now);
  const eightPm = 20 * 60;
  if (weekday === 6) return false; // Saturday
  if (weekday === 0) return minutes >= eightPm; // Sunday night: overnight session opens
  if (weekday === 5) return minutes < eightPm; // Friday: closes at 8 PM
  return true;
}

/** The most recent weekday close-plus-delay at or before `now`. */
export function lastBarCutoff(now: Date, cfg: ScheduleConfig = DEFAULT_SCHEDULE): Date {
  for (let back = 0; back < 8; back++) {
    const day = etParts(new Date(now.getTime() - back * 24 * 60 * MIN));
    if (day.weekday === 0 || day.weekday === 6) continue;
    const cutoff = etToUtc(day.date, cfg.barsAfterEtMin);
    if (cutoff.getTime() <= now.getTime()) return cutoff;
  }
  throw new Error("No weekday in the last week");
}

/**
 * The jobs due now, given when each last succeeded (null if never).
 * A job that has never run is due straight away, so a fresh install backfills.
 */
export function dueJobs(
  now: Date,
  lastSuccess: Record<JobKind, Date | null>,
  cfg: ScheduleConfig = DEFAULT_SCHEDULE,
): JobKind[] {
  const due: JobKind[] = [];
  const older = (last: Date | null, minutes: number) =>
    last === null || now.getTime() - last.getTime() >= minutes * MIN;

  if (lastSuccess.bars === null || lastSuccess.bars < lastBarCutoff(now, cfg)) due.push("bars");
  const open = inRefreshWindow(now);
  const regular = inRegularHours(now);
  const quotesEvery = regular ? cfg.quotesEveryMin : cfg.quotesOffHoursEveryMin;
  const portfolioEvery = regular ? cfg.portfolioEveryMin : cfg.portfolioOffHoursEveryMin;
  if ((open && older(lastSuccess.quotes, quotesEvery)) || lastSuccess.quotes === null) due.push("quotes");
  if ((open && older(lastSuccess.portfolio, portfolioEvery)) || lastSuccess.portfolio === null) {
    due.push("portfolio");
  }
  return due;
}
