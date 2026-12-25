// When each ingest job is due. Pure functions of the clock and the last run
// times, so the rules are testable without waiting.
//
// Placeholder hours until session times come from the broker (ARCHITECTURE.md,
// "Trading hours"): quotes and the portfolio refresh from Sunday 8 PM ET to
// Friday 8 PM ET, which covers Robinhood's overnight, pre-market, regular, and
// after-hours sessions; more often in regular hours, less often outside them.
// Daily bars refresh after each weekday's close and again the next morning.
// The earnings calendar refreshes once each weekday morning, before the
// agent's first run.
// The database is backed up nightly and a backup is restore-checked weekly.
// On a market holiday or after an early close (market-calendar.ts), quotes and
// the portfolio drop to the slower rate but keep running, so an order Dawn
// didn't place still shows. The other jobs run as on any weekday: harmless.

import { closeMinutes, isTradingDay, OPEN_MINUTES } from "@/lib/market-calendar";

export type JobKind = "bars" | "quotes" | "portfolio" | "earnings";

export interface ScheduleConfig {
  /** Refresh intervals during regular hours (9:30 AM to the close, on trading days). */
  quotesEveryMin: number;
  portfolioEveryMin: number;
  /** Refresh intervals in the extended and overnight sessions. Each refresh costs a little Claude usage. */
  quotesOffHoursEveryMin: number;
  portfolioOffHoursEveryMin: number;
  /** ET wall time after which the day's bar is final, in minutes after midnight. */
  barsAfterEtMin: number;
  /** ET wall time for a second bar fetch the morning after a trading day. */
  barsMorningEtMin: number;
  /** ET wall time of the weekday earnings calendar fetch. */
  earningsEtMin: number;
  /** ET wall time after which the nightly backup runs. */
  backupAfterEtMin: number;
  verifyEveryDays: number;
}

// Quotes and the portfolio share an interval so they come from one Claude CLI
// run. Quotes only feed the dashboard and the agent's research (which fetches
// fresh ones right before it runs); orders will always fetch their own.
export const DEFAULT_SCHEDULE: ScheduleConfig = {
  quotesEveryMin: 15,
  portfolioEveryMin: 15,
  quotesOffHoursEveryMin: 60,
  portfolioOffHoursEveryMin: 60,
  barsAfterEtMin: 16 * 60 + 30,
  barsMorningEtMin: 8 * 60,
  earningsEtMin: 7 * 60 + 30,
  backupAfterEtMin: 60,
  verifyEveryDays: 7,
};

/** Whether this moment is in the regular session, knowing holidays and early closes. */
export function inRegularHours(now: Date): boolean {
  const { date, minutes } = etParts(now);
  return isTradingDay(date) && minutes >= OPEN_MINUTES && minutes < closeMinutes(date);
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

/** Minutes in each candle of the 1D chart. */
export const CANDLE_MIN = 15;

/** The regular session of an ET date, and how many 15-minute candles it has: 26, or 14 when it closes early. */
export function session(day: string): { start: Date; end: Date; candles: number } {
  const close = closeMinutes(day);
  return { start: etToUtc(day, OPEN_MINUTES), end: etToUtc(day, close), candles: (close - OPEN_MINUTES) / CANDLE_MIN };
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

/**
 * The most recent moment daily bars should be fetched, at or before `now`:
 * after each weekday's close, and again the next morning, because Robinhood
 * may only publish a day's bar later in the evening.
 */
export function lastBarCutoff(now: Date, cfg: ScheduleConfig = DEFAULT_SCHEDULE): Date {
  for (let back = 0; back < 8; back++) {
    const day = etParts(new Date(now.getTime() - back * 24 * 60 * MIN));
    const times: number[] = [];
    if (day.weekday >= 1 && day.weekday <= 5) times.push(cfg.barsAfterEtMin); // a trading day's close
    if (day.weekday >= 2 && day.weekday <= 6) times.push(cfg.barsMorningEtMin); // the morning after one
    const passed = times
      .map((t) => etToUtc(day.date, t))
      .filter((cutoff) => cutoff.getTime() <= now.getTime())
      .sort((a, b) => b.getTime() - a.getTime());
    if (passed.length > 0) return passed[0];
  }
  throw new Error("No weekday in the last week");
}

/** The most recent weekday earnings fetch time at or before `now`. */
export function lastEarningsCutoff(now: Date, cfg: ScheduleConfig = DEFAULT_SCHEDULE): Date {
  for (let back = 0; back < 8; back++) {
    const day = etParts(new Date(now.getTime() - back * 24 * 60 * MIN));
    if (day.weekday < 1 || day.weekday > 5) continue;
    const cutoff = etToUtc(day.date, cfg.earningsEtMin);
    if (cutoff.getTime() <= now.getTime()) return cutoff;
  }
  throw new Error("No weekday in the last week");
}

export type MaintenanceKind = "backup" | "verify";

/**
 * Backups run once a day after 1 AM ET, or at the first chance after that if
 * the machine was off. The restore check runs weekly, once a backup exists.
 */
export function dueMaintenance(
  now: Date,
  last: { backup: Date | null; verify: Date | null },
  cfg: ScheduleConfig = DEFAULT_SCHEDULE,
): MaintenanceKind[] {
  const due: MaintenanceKind[] = [];
  const today = etParts(now);
  let cutoff = etToUtc(today.date, cfg.backupAfterEtMin);
  if (cutoff > now) cutoff = etToUtc(etParts(new Date(now.getTime() - 24 * 60 * MIN)).date, cfg.backupAfterEtMin);
  if (last.backup === null || last.backup < cutoff) due.push("backup");
  const haveBackup = last.backup !== null || due.includes("backup");
  if (haveBackup && (last.verify === null || now.getTime() - last.verify.getTime() >= cfg.verifyEveryDays * 24 * 60 * MIN)) {
    due.push("verify");
  }
  return due;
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
  // Last, so a combined quotes-and-portfolio run stays back to back.
  if (lastSuccess.earnings === null || lastSuccess.earnings < lastEarningsCutoff(now, cfg)) due.push("earnings");
  return due;
}
