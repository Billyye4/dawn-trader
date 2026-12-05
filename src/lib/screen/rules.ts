import { atr, rsi, sma, type PriceBar } from "@/lib/indicators";

export const RULE_SET_VERSION = "trend-v1";
export const RULE_STATUS = "experimental" as const;

export interface RuleCheck { name: string; value: number | null; threshold: string; passed: boolean }
export interface ScreenSignal {
  score: number;
  passed: boolean;
  failedRule: string | null;
  indicators: { sma50: number | null; rsi14: number | null; atr14: number | null; averageVolume20: number | null };
  rules: RuleCheck[];
  stop: number | null;
  target: number | null;
}

export function levels(entry: number, volatility: number) {
  return { stop: entry - 2 * volatility, target: entry + 3 * volatility };
}

/** Caller supplies only the prefix available at the signal time. */
export function screen(bars: readonly PriceBar[]): ScreenSignal {
  const closes = bars.map(b => b.close);
  const indicators = {
    sma50: sma(closes, 50), rsi14: rsi(closes), atr14: atr(bars),
    averageVolume20: sma(bars.slice(0, -1).map(b => b.volume), 20),
  };
  const last = bars.at(-1);
  const ready = bars.length >= 50 && indicators.atr14 !== null && indicators.atr14 > 0;
  const rules: RuleCheck[] = [
    { name: "trend", value: last && indicators.sma50 ? last.close / indicators.sma50 : null,
      threshold: "close > SMA(50)", passed: !!last && indicators.sma50 !== null && last.close > indicators.sma50 },
    { name: "momentum", value: indicators.rsi14, threshold: "40 <= RSI(14) <= 70",
      passed: indicators.rsi14 !== null && indicators.rsi14 >= 40 && indicators.rsi14 <= 70 },
    { name: "volume", value: last?.volume ?? null, threshold: "volume >= prior 20-bar average",
      passed: !!last && indicators.averageVolume20 !== null && last.volume >= indicators.averageVolume20 },
  ];
  const risk = ready && last ? levels(last.close, indicators.atr14!) : { stop: null, target: null };
  const failedRule = !ready ? "insufficient-history-or-volatility" :
    risk.stop! <= 0 ? "nonpositive-stop" : rules.find(r => !r.passed)?.name ?? null;
  return { score: ready ? Math.round(rules.filter(r => r.passed).length / rules.length * 100) : 0,
    passed: failedRule === null, failedRule, indicators, rules, ...risk };
}
