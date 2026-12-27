// The same random sequences through Dawn's Robinhood code, with a Claude that
// skips calls and loses answers. See helpers/stop-random.ts.

import { describe } from "vitest";
import { stopsWhateverHappens } from "./helpers/stop-random";
import { throughRobinhood } from "./helpers/robinhood";

describe("stops and sales through Robinhood's code, whatever happens", () => stopsWhateverHappens((m, tape) => {
  const seen = { skipped: 0, lost: 0, twice: 0 };
  let n = 0;
  const { broker, sent } = throughRobinhood(m.broker, () => m.m.now, ({ tool }) => {
    const roll = tape[n++ % tape.length];
    if (tool === "place_equity_order" && sent.filter((s) => s.tool === tool && s.input.ref_id === sent.at(-1)!.input.ref_id).length > 1) seen.twice++;
    if (roll < 12) { seen.skipped++; return "skips"; }
    if (roll < 20) { seen.lost++; return "loses"; }
    return "makes";
  });
  return { using: broker, seen: () => { if (seen.twice > 0) throw new Error("The same order was sent twice."); return { skipped: seen.skipped, lost: seen.lost }; } };
}));
