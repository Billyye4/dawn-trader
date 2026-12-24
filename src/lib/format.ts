// Number and time formatting for the screens. Gains and losses always carry a
// sign (+ or −, the real minus sign) so color is never the only cue.

const ET = "America/New_York";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function money(value: number): string {
  return usd.format(value);
}

/** Money with an explicit sign: +$12.40, −$3.10, $0.00. */
export function signedMoney(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  if (rounded === 0) return usd.format(0);
  return `${rounded > 0 ? "+" : "−"}${usd.format(Math.abs(rounded))}`;
}

/** A fraction as a signed percent: 0.006 → +0.60%. */
export function signedPercent(fraction: number, digits = 2): string {
  const pct = fraction * 100;
  const rounded = Number(pct.toFixed(digits));
  if (rounded === 0) return `${(0).toFixed(digits)}%`;
  return `${rounded > 0 ? "+" : "−"}${Math.abs(rounded).toFixed(digits)}%`;
}

/** Share counts: whole numbers as is, fractional shares to up to 6 places. */
export function shares(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 }).format(value);
}

/** USD cost of Claude usage, to the cent, or to a tenth of a cent below a dollar. */
export function cost(value: number): string {
  return value < 1 ? `$${value.toFixed(3)}` : usd.format(value);
}

/** "just now", "4 min ago", "3 h ago", "2 days ago". */
export function ago(then: Date, now: Date): string {
  const sec = Math.max(0, Math.round((now.getTime() - then.getTime()) / 1000));
  if (sec < 60) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

const etTime = new Intl.DateTimeFormat("en-US", { timeZone: ET, hour: "numeric", minute: "2-digit" });
const etDay = new Intl.DateTimeFormat("en-US", { timeZone: ET, month: "short", day: "numeric" });
const etKey = new Intl.DateTimeFormat("en-CA", { timeZone: ET, year: "numeric", month: "2-digit", day: "2-digit" });
const etLong = new Intl.DateTimeFormat("en-US", { timeZone: ET, weekday: "long", month: "long", day: "numeric" });

/** "9:14 AM" today, "Yesterday 9:14 AM", or "Dec 2, 9:14 AM", all in ET. */
export function etWhen(then: Date, now: Date): string {
  const day = etKey.format(then);
  if (day === etKey.format(now)) return etTime.format(then);
  if (day === etKey.format(new Date(now.getTime() - 86_400_000))) return `Yesterday ${etTime.format(then)}`;
  return `${etDay.format(then)}, ${etTime.format(then)}`;
}

/** "Thursday, December 4" in ET. */
export function etLongDate(d: Date): string {
  return etLong.format(d);
}

/** "Dec 4" in ET. */
export function etShortDate(d: Date): string {
  return etDay.format(d);
}

const etWeekday = new Intl.DateTimeFormat("en-US", { timeZone: ET, weekday: "short" });

/** A time within the next week: "3:20 AM ET" today, or "Thu 10:00 AM ET". */
export function etSoon(then: Date, now: Date): string {
  const time = `${etTime.format(then)} ET`;
  return etKey.format(then) === etKey.format(now) ? time : `${etWeekday.format(then)} ${time}`;
}

/** A token count to read at a glance: 950, 61k, 1.4M. */
export function compactTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 999_500) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}
