// What each Windows alert says. Fixed text only: never an amount, a symbol, an
// account detail or an error message, because alerts show on the lock screen.

export const ALERT_KINDS = ["unknown-order", "order-problem", "exit-problem", "approval", "order-update", "exit", "split", "suggestions", "agent", "refresh", "backup"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export interface AlertText {
  title: string;
  body: string;
}

export const ALERT_TEXT: Record<AlertKind | "test", AlertText> = {
  "unknown-order": { title: "Dawn stopped itself", body: "An order Dawn didn't place showed up in your account. Open Today to check it." },
  "order-problem": { title: "Dawn stopped itself", body: "Something unexpected happened with an order. Open Positions to check it." },
  "exit-problem": { title: "Dawn: a stock may not be protected", body: "A sale hasn't gone through, no stop is held, or prices can't be checked. Open Positions now." },
  exit: { title: "Dawn: exit filled", body: "Dawn sold at a stop, at a target or after its time limit. Open Positions to see it." },
  split: { title: "Dawn: a stock split", body: "A stock Dawn follows split, so Dawn updated its prices and any stop and target. Open Positions to check." },
  "order-update": { title: "Dawn: order update", body: "An order you approved is finished. Open Positions to see it." },
  approval: { title: "Dawn: waiting for you", body: "An order is waiting for your approval. Open the inbox to check it." },
  suggestions: { title: "Dawn: new suggestions", body: "The agent has new suggestions in your inbox." },
  agent: { title: "Dawn: the agent needs attention", body: "A scheduled agent run didn't finish. Open Agent to see why." },
  refresh: { title: "Dawn: prices aren't updating", body: "Robinhood refreshes keep failing. Open Today to check." },
  backup: { title: "Dawn: backup problem", body: "A backup or restore check failed. Open Today to check." },
  test: { title: "Dawn: test alert", body: "Alerts work. Nothing needs your attention." },
};

/** The alerts you can turn off, as Settings names them. "unknown-order", "order-problem" and "exit-problem" always alert. */
export const OPTIONAL_KINDS = ["approval", "order-update", "exit", "split", "suggestions", "agent", "refresh", "backup"] as const satisfies readonly AlertKind[];
export type OptionalKind = (typeof OPTIONAL_KINDS)[number];

export const ALERT_LABEL: Record<AlertKind, { label: string; when: string }> = {
  "unknown-order": { label: "Dawn stopped itself", when: "An order Dawn didn't place showed up." },
  "order-problem": { label: "Order problem", when: "Something unexpected happened with one of Dawn's orders, so it stopped itself." },
  "exit-problem": { label: "Stock not protected", when: "A sale at a stop, at a target or on day 20 hasn't gone through after 5 minutes, or for 5 minutes while the market is open a stock had no stop at the broker or prices couldn't be checked." },
  approval: { label: "Waiting for your approval", when: "A pick passed every check and needs your yes or no." },
  "order-update": { label: "Order update", when: "An order you approved filled, was cancelled, was refused or never reached the broker." },
  exit: { label: "Exit filled", when: "Dawn sold shares at a stop, at a target or on day 20." },
  split: { label: "Stock split", when: "A stock Dawn holds or watches split, and Dawn updated its numbers." },
  suggestions: { label: "New suggestions", when: "A scheduled agent run made picks." },
  agent: { label: "Agent needs attention", when: "A run failed, got stuck, or was blocked by an unknown cost or the budget." },
  refresh: { label: "Prices aren't updating", when: "Robinhood refreshes failed 3 times in a row." },
  backup: { label: "Backup problem", when: "A backup or restore check failed." },
};

export const isAlertKind = (s: string): s is AlertKind => (ALERT_KINDS as readonly string[]).includes(s);
