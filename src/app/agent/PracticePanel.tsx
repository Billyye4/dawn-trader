import { Empty, Panel } from "@/components/screen";
import { PRACTICE_DAYS, PRACTICE_MIN, type PracticeResult } from "@/lib/approvals/practice";
import { signedPercent } from "@/lib/format";

/** Whether your practice Yes picks did better than your No picks. */
export function PracticePanel({ result }: { result: PracticeResult }) {
  const rows = [["Yes", result.yes], ["No", result.no]] as const;
  const any = result.yes.answered + result.no.answered > 0;
  return (
    <Panel title="Your practice answers" labelledBy="practice">
      {!any ? (
        <Empty title="No practice answers yet">Answer Yes or No to research picks in the inbox before the market closes.</Empty>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">Practice answers against SPY</caption>
              <thead><tr>{["Your answer", "Picks", "Scored", "Beat SPY", "Average against SPY"].map((h) => <th key={h} className="px-3 py-2 text-left font-medium">{h}</th>)}</tr></thead>
              <tbody>
                {rows.map(([label, g]) => (
                  <tr key={label}>
                    <td className="px-3 py-2">{label}</td>
                    <td className="px-3 py-2">{g.answered}</td>
                    <td className="px-3 py-2">{g.scored}</td>
                    <td className="px-3 py-2">{g.scored ? `${g.beatSpy} of ${g.scored}` : "—"}</td>
                    <td className="px-3 py-2">{g.meanExcessPct === null ? "pending" : signedPercent(g.meanExcessPct / 100)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-sm" data-testid="practice-note">
            {result.enough
              ? "If your judgement helps, Yes should be clearly above No. With this few picks, a small gap is still luck."
              : `Too few to judge: this needs at least ${PRACTICE_MIN} scored picks of each.`}
          </p>
        </>
      )}
      <p className="text-xs text-muted-foreground">
        Each pick is measured from the close on the day your answer was due to the close {PRACTICE_DAYS} trading days later, against SPY. The same stock, day and answer counts once. Nothing is bought, and the agent&apos;s own scores don&apos;t change.
      </p>
    </Panel>
  );
}
