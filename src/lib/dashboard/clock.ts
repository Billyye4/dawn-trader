import { etParts } from "@/lib/worker/schedule";

/**
 * Readings on a market-time clock, oldest first: seconds as if market time were
 * UTC, which is how the chart library takes a local clock. The library needs
 * each time to be later than the one before.
 */
export function onTheClock(rows: readonly { ts: Date; value: number }[]): { time: number; value: number }[] {
  const out: { time: number; value: number }[] = [];
  for (const { ts, value } of rows) {
    const { date, minutes } = etParts(ts);
    const time = Date.parse(`${date}T00:00:00Z`) / 1000 + minutes * 60 + ts.getUTCSeconds();
    // The clocks go back an hour once a year, and two readings can share a second: the later one counts.
    while (out.length > 0 && out[out.length - 1].time >= time) out.pop();
    out.push({ time, value });
  }
  return out;
}
