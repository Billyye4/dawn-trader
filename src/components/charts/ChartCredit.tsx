/**
 * The credit TradingView's license asks for: a link to its site on every page
 * that uses its charts. It stands in for the logo the library would otherwise
 * draw over the chart (`attributionLogo` in theme.ts), so every chart needs it.
 */
export function ChartCredit() {
  return (
    <p className="text-xs text-muted-foreground">
      Charts by{" "}
      <a
        href="https://www.tradingview.com/"
        target="_blank"
        rel="noopener noreferrer"
        className="rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        TradingView
      </a>
    </p>
  );
}
