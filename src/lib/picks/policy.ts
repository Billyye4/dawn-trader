// The fixed choices and numbers for scoring your own picks, as published in
// docs/research/my-picks.md before the first pick. Changing a number after a
// pick exists is tuning, and needs a new note and version.

export const PICKS_V1 = Object.freeze({
  version: "my-picks-v1",
  benchmark: "SPY",
  /** Trading days from the start to the score that decides, and to the one that's only shown. */
  days: 21,
  longDays: 63,
  /** How many watched stocks a pick is compared with: those that move about as much a day. */
  similar: 5,
  /** Daily bars used for how much a stock moves, all from before the pick's start. */
  historyBars: 60,
  /** Judged once there are this many scored picks, from this many different days... */
  minPicks: 40,
  minDays: 20,
  /** ...that started in at least this many different stretches of `days` trading days. */
  minStretches: 5,
  /** Or on this date, with at least `minAtDeadline` scored picks. */
  deadline: "2027-12-22",
  minAtDeadline: 20,
  /** The range is this many times as wide as a usual 95% one. Set on made-up markets only. */
  width: 1.25,
});

export const REASONS = Object.freeze({
  news: "Deal or product news",
  earnings: "Earnings",
  fell: "Fell a lot, still promising",
  other: "Other",
});
export type Reason = keyof typeof REASONS;

export const SALE_REASONS = Object.freeze({
  trailing: "Trailing stop",
  market: "Weak market",
  company: "Company news",
  government: "Government",
  competitor: "Competitor",
  other: "Other",
});
export type SaleReason = keyof typeof SALE_REASONS;

export const isReason = (v: unknown): v is Reason => typeof v === "string" && Object.hasOwn(REASONS, v);
export const isSaleReason = (v: unknown): v is SaleReason => typeof v === "string" && Object.hasOwn(SALE_REASONS, v);

export const NOTE_MAX = 500;
/** Picked stocks outside the watchlist whose prices Dawn fetches at one time. */
export const MAX_EXTRA = 40;
