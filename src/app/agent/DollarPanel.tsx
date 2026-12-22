import { Panel, pnlClass } from "@/components/screen";
import { CHECK_DATE_TEXT, CHECK_DAYS, CHECK_PICKS, DOLLAR_HORIZON, DOLLAR_SOURCE_LABEL, sampleNote, type DollarScores } from "@/lib/agent/dollars";
import { POLICIES, POLICY_LABEL } from "@/lib/agent/policy";
import { pretendLabel } from "@/lib/agent/pretend-amount";
import { VALIDATION } from "@/lib/backtest/engine";
import { money, signedMoney } from "@/lib/format";
import { CHECK_STOCKS } from "@/lib/research/universe";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The 5-session scores as pretend money, one table per candidate policy. */
export function DollarPanel({ scores, amountCents }: { scores: DollarScores; amountCents: number }) {
  const amount = pretendLabel(amountCents);
  return (
    <Panel title="In dollars (pretend money)" labelledBy="dollars">
      <p className="text-sm text-muted-foreground">
        What {amount} put into every pick would have made. Nothing was bought. Each pick is held for {DOLLAR_HORIZON} trading
        days, ignoring its stop and target, and may be part of a share. An estimated {(VALIDATION.costBps / 100).toFixed(2)}%
        trading cost is taken off, which hasn&apos;t been checked against real Robinhood prices. Picks overlap, so this
        isn&apos;t what one {amount} account would earn. Change the amount in Settings.
      </p>
      {POLICIES.map((policy) => {
        const table = scores.tables[policy];
        return (
          <div key={policy} className="flex flex-col gap-2" data-testid={"dollars-" + policy}>
            <h3 className="text-sm font-medium">{POLICY_LABEL[policy]}</h3>
            <p className="text-xs text-muted-foreground">
              {plural(table.picks, "pick")} counted ({table.cyclePicks} this cycle): {sampleNote(table.picks, table.days)}. {table.waiting} waiting for scores.
            </p>
            {policy === "screen-only" && (
              <p className="text-xs text-muted-foreground">
                {scores.checkPicks} of {CHECK_PICKS} picks scored for the research check, from {scores.checkDays} of {CHECK_DAYS} different
                days. {scores.checkPicksWithChoice} of those picks had more than one stock to choose from. The check runs once it has
                enough of both, or on {CHECK_DATE_TEXT}. Only runs that screened all {CHECK_STOCKS.length} of its stocks count. These
                dollars don&apos;t count toward its verdict.
              </p>
            )}
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <caption className="sr-only">{POLICY_LABEL[policy]}: pretend dollars by source</caption>
                <thead>
                  <tr>
                    {["Source", "This cycle", "All time", "Average per pick"].map((h) => (
                      <th key={h} scope="col" className="px-1.5 py-2 sm:px-3 text-left font-medium">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {table.rows.map((row) => (
                    <tr key={row.source}>
                      <th scope="row" className="px-1.5 py-2 sm:px-3 text-left font-normal">{DOLLAR_SOURCE_LABEL[row.source]}</th>
                      {[table.cyclePicks ? row.cycleDollars : null, table.picks ? row.totalDollars : null, row.averageDollars].map((v, i) => (
                        <td key={i} className={`px-1.5 py-2 sm:px-3 ${v === null ? "text-muted-foreground" : pnlClass(Math.round(v * 100))}`}>
                          {v === null ? "—" : signedMoney(v)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        );
      })}
      <p className="text-sm text-muted-foreground">
        The agent&apos;s own runs cost {money(scores.agentCostUsd)} of real money this cycle. That isn&apos;t taken off the figures above.
      </p>
    </Panel>
  );
}
