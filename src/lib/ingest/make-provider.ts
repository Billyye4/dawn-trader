import { env, isDemoDatabase } from "@/lib/env";
import { FakeProvider } from "./fake-provider";
import { RobinhoodProvider } from "./robinhood-provider";
import type { MarketDataProvider } from "./types";

/** The provider .env asks for. Shared by the worker and `npm run refresh`. */
export function makeProvider(): MarketDataProvider {
  if (env.DAWN_PROVIDER === "fake") {
    // Generated prices must never mix with real ones.
    if (!isDemoDatabase(env.DATABASE_URL)) {
      throw new Error('DAWN_PROVIDER="fake" is only allowed with a demo database (DATABASE_URL containing "demo").');
    }
    return new FakeProvider();
  }
  return new RobinhoodProvider({
    command: env.DAWN_CLAUDE_BIN ? [env.DAWN_CLAUDE_BIN] : undefined,
    model: env.DAWN_BRIDGE_MODEL,
  });
}
