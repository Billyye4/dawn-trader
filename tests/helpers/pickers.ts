import { PICKS_V1 } from "@/lib/picks/policy";
import type { JudgedRow } from "@/lib/picks/score";
import { rng } from "@/lib/research/baseline";

// Made-up markets and people who pick stocks in them, to see how often picks
// with no skill would pass by luck, and how often a real edge is found. Every
// number is invented; one month's gap to the market is about as wide as on the
// 30 watched stocks (around 10 points).

export type Picker = "any" | "one group" | "wildest" | "same few";
export interface Scenario {
  picker: Picker;
  /** Picks per trading day. */
  pace: number;
  /** Volatility drifts, and some days are three times wilder. */
  rough: boolean;
  /** Points a month the picks really gain. */
  edge?: number;
}

const STOCKS = 40, WATCHED = 30, GROUPS = 6, WARMUP = 60, PICKING = 215;

/** A 2027 date for each trading day, in order and never the same twice. */
const dateAt = (i: number) => new Date(Date.UTC(2027, 0, 4) + Math.floor(i * 1.45) * 86_400_000).toISOString().slice(0, 10);

export function madeUpPicks(seed: number, { picker, pace, rough, edge = 0 }: Scenario): JudgedRow[] {
  const r = rng(seed), g = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
  const { days: month, similar } = PICKS_V1, total = WARMUP + PICKING + month + 1;
  const stocks = Array.from({ length: STOCKS }, (_, i) => ({ group: i % GROUPS, beta: 0.6 + r(), wild: 0.008 + r() * 0.021, drift: (g() * 0.1) / 252 }));
  const price = stocks.map(() => [0]), usual = stocks.map(() => [0]), market = [0];
  let mood = 0;
  for (let d = 1; d < total; d++) {
    mood = rough ? 0.97 * mood + 0.12 * g() : 0;
    const w = Math.exp(mood), m = 0.0004 + 0.009 * w * g(), groups = Array.from({ length: GROUPS }, () => 0.008 * w * g());
    market.push(market[d - 1] + m);
    stocks.forEach((s, i) => {
      const x = s.drift + s.beta * m + groups[s.group] + (rough && r() < 0.03 ? 3 : 1) * s.wild * w * g();
      price[i].push(price[i][d - 1] + x);
      usual[i].push(0.9 * usual[i][d - 1] + 0.1 * Math.abs(x));
    });
  }
  const all = stocks.map((_, i) => i), group = Math.floor(r() * GROUPS), few = [0, 1, 2, 3].map(() => Math.floor(r() * STOCKS));
  const pool = picker === "any" ? all : picker === "one group" ? all.filter((i) => stocks[i].group === group)
    : picker === "wildest" ? [...all].sort((a, b) => stocks[b].wild - stocks[a].wild).slice(0, 8) : few;
  const gain = (path: number[], d: number) => (Math.exp(path[d + month] - path[d]) - 1) * 100;
  const rows: JudgedRow[] = [];
  for (let d = WARMUP; d < WARMUP + PICKING; d++) {
    for (let n = Math.floor(pace) + (r() < pace % 1 ? 1 : 0); n > 0; n--) {
      const i = pool[Math.floor(r() * pool.length)], gap = (j: number) => Math.abs(usual[j][d - 1] - usual[i][d - 1]);
      const near = all.slice(0, WATCHED).filter((j) => j !== i).sort((a, b) => gap(a) - gap(b)).slice(0, similar);
      const own = gain(price[i], d) + edge;
      rows.push({ symbol: `S${i}`, start: d, startDay: dateAt(d - WARMUP), endDay: dateAt(d - WARMUP + month), spy: own - gain(market, d), similar: own - near.reduce((sum, j) => sum + gain(price[j], d), 0) / similar });
    }
  }
  return rows;
}
