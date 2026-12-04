// When each ingest job is due. Pure functions of the clock and the last run
// times, so the rules are testable without waiting.
//
// Placeholder hours until session times come from the broker (ARCHITECTURE.md,
// "Trading hours"): quotes and the portfolio refresh from Sunday 8 PM ET to
// Friday 8 PM ET, which covers Robinhood's overnight, pre-market, regular, and
// after-hours sessions. Daily bars refresh once after each weekday's close.
// Holidays aren't modeled; a run on a holiday is harmless.

export type JobKind = "bars" | "quotes" | "portfolio";

export interface ScheduleConfig {
  quotesEveryMin: number;
  portfolioEveryMin: number;
  /** ET wall time after which the day's bar is final, in minutes after midnight. */
  barsAfterEtMin: number;
}

export const DEFAULT_SCHEDULE: ScheduleConfig = {
  quotesEveryMin: 5,
  portfolioEveryMin: 15,
  barsAfterEtMin: 16 * 60 + 30,
};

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
  if ((open && older(lastSuccess.quotes, cfg.quotesEveryMin)) || lastSuccess.quotes === null) due.push("quotes");
  if ((open && older(lastSuccess.portfolio, cfg.portfolioEveryMin)) || lastSuccess.portfolio === null) {
    due.push("portfolio");
  }
  return due;
}
