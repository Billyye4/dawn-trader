import type { Metadata } from "next";
import { Placeholder } from "@/components/screen";

export const metadata: Metadata = { title: "Screener · Dawn" };

export default function ScreenerPage() {
  return (
    <Placeholder title="Screener" phase="phase 3">
      <p>
        Every watchlist symbol from the latest screen run, with its score, whether it passed or the first rule it
        failed, and the backtest&apos;s hit-rate range and holdout result.
      </p>
    </Placeholder>
  );
}
