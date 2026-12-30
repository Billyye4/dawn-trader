// Ask Robinhood to preview an order, without placing one.
//
//   npm run order:preview -- SYMBOL
//
// During market hours, with your review_equity_order deny rule taken out for a
// moment. What it does, and why it can't place an order, is explained in
// src/lib/broker/order-rehearsal.ts. Cost: about 5 short Claude runs on Haiku.

import "dotenv/config";
import { rehearse } from "../src/lib/broker/order-rehearsal";

rehearse(process.argv.slice(2)).then((ok) => {
  if (!ok) process.exitCode = 1;
}, (error: unknown) => {
  console.error(error instanceof Error ? error.message : "It failed.");
  process.exitCode = 1;
});
