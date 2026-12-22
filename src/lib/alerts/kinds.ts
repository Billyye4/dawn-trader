// What each Windows alert says. Fixed text only: never an amount, a symbol, an
// account detail or an error message, because alerts show on the lock screen.

export const ALERT_KINDS = ["unknown-order", "approval", "suggestions", "agent", "refresh", "backup"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export interface AlertText {
  title: string;
  body: string;
}

export const ALERT_TEXT: Record<AlertKind | "test", AlertText> = {
  "unknown-order": { title: "Dawn stopped itself", body: "An order Dawn didn't place showed up in your account. Open Today to check it." },
  approval: { title: "Dawn: waiting for you", body: "An order is waiting for your approval. Open the inbox to check it." },
  suggestions: { title: "Dawn: new suggestions", body: "The agent has new suggestions in your inbox." },
  agent: { title: "Dawn: the agent needs attention", body: "A scheduled agent run didn't finish. Open Agent to see why." },
  refresh: { title: "Dawn: prices aren't updating", body: "Robinhood refreshes keep failing. Open Today to check." },
  backup: { title: "Dawn: backup problem", body: "A backup or restore check failed. Open Today to check." },
  test: { title: "Dawn: test alert", body: "Alerts work. Nothing needs your attention." },
};

/** The alerts you can turn off, as Settings names them. "unknown-order" always alerts. */
export const OPTIONAL_KINDS = ["approval", "suggestions", "agent", "refresh", "backup"] as const satisfies readonly AlertKind[];
export type OptionalKind = (typeof OPTIONAL_KINDS)[number];

export const ALERT_LABEL: Record<AlertKind, { label: string; when: string }> = {
  "unknown-order": { label: "Dawn stopped itself", when: "An order Dawn didn't place showed up." },
  approval: { label: "Waiting for your approval", when: "A pick passed every check and needs your yes or no." },
  suggestions: { label: "New suggestions", when: "A scheduled agent run made picks." },
  agent: { label: "Agent needs attention", when: "A run failed, got stuck, or was blocked by an unknown cost or the budget." },
  refresh: { label: "Prices aren't updating", when: "Robinhood refreshes failed 3 times in a row." },
  backup: { label: "Backup problem", when: "A backup or restore check failed." },
};

export const isAlertKind = (s: string): s is AlertKind => (ALERT_KINDS as readonly string[]).includes(s);
