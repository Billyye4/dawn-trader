import { compactTokens } from "@/lib/format";
import { addTokens, NO_TOKENS, type CliUsage } from "@/lib/claude-usage/read";
import { freshSchema, orderKey, previewDifference, previewSchema, type OrderToSend, type Preview } from "@/lib/execution/broker";
import { symbolSchema } from "@/lib/ingest/types";
import { sessionLabel } from "@/lib/market-session";
import { bridgeOrder, bridgeRead, serverStatus, type BridgeOptions, type OrderCall } from "./cli-bridge";
import { responseText } from "./robinhood";
import { isRefusal, RobinhoodOrders } from "./robinhood-orders";
import { parsedOrRaw, plainWords, shapeOf } from "./shape";
import { LOCKED_TOOLS, ORDER_TOOLS } from "./tools";

// npm run order:preview -- SYMBOL (scripts/preview-order.ts)
//
// Asks Robinhood what it would do with a buy and a stop, through the same code
// a real order would use, and shows whether Dawn understands the answers.
// Robinhood calls this "simulate a stock order without placing it".
//
// It can't place anything:
//   - it stops unless your own deny rules hide every tool that can change something;
//   - previewOnly() below passes on one tool and refuses the rest;
//   - the gate on each Claude run allows only the one planned call.
//
// Nothing is saved, and Robinhood's own text is printed with every digit
// masked, since it can mention balances or an account number.

/** The one order tool this file may use. */
const PREVIEW_TOOL = "review_equity_order";
/** How far under the price the example stop sits. It's only an example: Dawn's real stops come from the approved pick. */
const STOP_BELOW = 0.05;
const MAX_TEXT = 4_000;

/** Lets previews through and refuses every other order call before it starts. */
export function previewOnly(send: typeof bridgeOrder, heard: (call: OrderCall) => void = () => {}): typeof bridgeOrder {
  return async (call, options) => {
    if (call.tool !== PREVIEW_TOOL) throw new Error("This command only asks for previews.");
    const answer = await send(call, options);
    heard(answer);
    return answer;
  };
}

/** Text from Robinhood, safe to print: no digit in any script, and nothing that could steer the terminal. */
export const masked = (text: string): string => text.replace(/\p{N}/gu, "#").replace(/[^\P{C}\n]/gu, " ").slice(0, MAX_TEXT);

const errorText = (error: unknown): string => masked(error instanceof Error ? error.message : String(error));
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Every piece of text inside a warning, with where it was. */
function textsIn(value: unknown, path: string, depth = 0): string[] {
  if (depth > 6) return [];
  if (typeof value === "string") return value.trim() ? [`${path}: ${value}`] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => textsIn(v, `${path}[${i}]`, depth + 1));
  return isObject(value) ? Object.entries(value).flatMap(([k, v]) => textsIn(v, `${path}.${k}`, depth + 1)) : [];
}

export interface Line {
  /** OK: as Dawn expects. NOTE: worth knowing, and nothing is wrong with Dawn. PROBLEM: Dawn didn't understand it. */
  mark: "OK" | "NOTE" | "PROBLEM";
  text: string;
}

/** An answer's own fields, or null if it has none. */
function answerData(value: unknown): Record<string, unknown> | null {
  return isObject(value) ? (isObject(value.data) ? value.data : value) : null;
}
const answerOf = (response: unknown): unknown => parsedOrRaw(responseText(response) ?? response);

/** What one preview showed. `preview` is Dawn's reading of the answer, or the error it ended with. */
export function judgePreview(order: OrderToSend, call: OrderCall | null, preview: Preview | Error): Line[] {
  if (call === null) return [{ mark: "PROBLEM", text: `It couldn't be asked: ${errorText(preview)}` }];
  if (call.kind === "not-made") return [{ mark: "NOTE", text: "Claude skipped the call, so Robinhood was never asked. Run it again to see an answer." }];
  if (call.kind === "unknown") return [{ mark: "NOTE", text: `No clear answer: ${masked(call.why)}` }];
  const said = call.kind === "failed" ? call.error : (responseText(call.response) ?? "");
  if (isRefusal(said)) return [{ mark: "NOTE", text: `Robinhood refused it: ${masked(said)}` }];
  if (call.kind === "failed") return [{ mark: "PROBLEM", text: `The call failed in a way Dawn doesn't know: ${masked(said)}` }];

  if (preview instanceof Error) return [{ mark: "PROBLEM", text: `Dawn couldn't read the answer: ${errorText(preview)}` }];
  const read = previewSchema.safeParse(preview);
  if (!read.success) {
    const fields = [...new Set(read.error.issues.map((i) => i.path.join(".")))].join(", ");
    return [{ mark: "PROBLEM", text: `Dawn couldn't read part of the answer: ${fields}` }];
  }
  const different = previewDifference(order, read.data);
  const { hold } = read.data;
  const data = answerData(answerOf(call.response));
  const unsaid = ([["time_in_force", "how long the order lasts"], ["market_hours", "which hours it trades in"]] as const).filter(([k]) => (data?.[k] ?? null) === null).map(([, words]) => words);
  return [
    different
      ? { mark: "PROBLEM", text: `Dawn reads a different ${different}. With a real order this would turn the kill switch on.` }
      : { mark: "OK", text: "Stock, side, type, shares and price match the order." },
    ...(unsaid.length > 0 ? [{ mark: "NOTE" as const, text: `The answer doesn't say ${unsaid.join(" or ")}, so a preview can't confirm that.` }] : []),
    hold ? { mark: "NOTE", text: `Dawn would wait: ${hold.detail}${hold.rule === "tradeApprovals" ? " For this check, leave your trade approvals as they are." : ""}` } : { mark: "OK", text: "No approval needed and no warning, so Dawn would go on." },
  ];
}

/** The answer itself, without its numbers: what a test case or a fix needs. */
export function describeAnswer(call: OrderCall): string[] {
  if (call.kind !== "answer") return [];
  const value = answerOf(call.response);
  const data = answerData(value);
  if (!data || !isObject(value)) return [`text: ${masked(String(value))}`];
  const checks = data.order_checks;
  const out = [`structure: ${masked(JSON.stringify(shapeOf(data)))}`, `words: ${masked(plainWords(data).join(", "))}`];
  // Said apart from Dawn's reading, which stops at the first reason to wait.
  const warnings = textsIn(checks, "order_checks");
  out.push(warnings.length > 0 ? `warning: ${masked(warnings.join("\n"))}` : `warning: ${isObject(checks) && Object.keys(checks).length === 0 ? "none" : "no text"}`);
  if (typeof value.guide === "string") out.push(`Robinhood's advice: ${masked(value.guide)}`);
  return out;
}

export interface Rehearsal {
  clock?: () => Date;
  print?: (line: string) => void;
  bridge?: BridgeOptions;
  status?: typeof serverStatus;
  read?: typeof bridgeRead;
  send?: typeof bridgeOrder;
}

/** Asks for both previews and prints what they show. True when Dawn understood everything it was told. */
export async function rehearse(args: readonly string[], options: Rehearsal = {}): Promise<boolean> {
  const { clock = () => new Date(), print = console.log, status = serverStatus, read = bridgeRead, send = bridgeOrder } = options;
  const name = symbolSchema.safeParse(args[0]?.toUpperCase());
  if (args.length !== 1 || !name.success) {
    print("Name one stock by its ticker: npm.cmd run order:preview -- SYMBOL");
    return false;
  }
  const symbol = name.data;
  const session = sessionLabel(clock());
  if (!session.open) {
    print(`The market isn't open, and Robinhood's answer would mostly be about that. ${session.text}.`);
    return false;
  }

  let tokens: CliUsage["tokens"] = NO_TOKENS;
  let plan: CliUsage["plan"] = [];
  let runs = 0;
  const onUsage = (u: CliUsage) => {
    runs++;
    tokens = addTokens(tokens, u.tokens);
    if (u.plan.length > 0) plan = u.plan;
  };
  const bridge = { ...options.bridge, onUsage };

  print("This asks for previews only. It can't place an order.\n");
  let visible: string[];
  try {
    const server = await status(bridge);
    if (server.status !== "connected") {
      print(`PROBLEM  Robinhood isn't connected (${masked(server.status)}). Run "claude mcp list" in the Dawn folder, and sign in with /mcp if it asks.`);
      return false;
    }
    visible = [...ORDER_TOOLS, ...LOCKED_TOOLS].filter((t) => server.tools.includes(t));
  } catch (error) {
    print(`PROBLEM  Claude's tools couldn't be checked: ${errorText(error)}`);
    return false;
  }
  const reminder = `\nNow put the ${PREVIEW_TOOL} deny rule back in your Claude settings.`;
  const others = visible.filter((t) => t !== PREVIEW_TOOL);
  if (others.length > 0) {
    print(`PROBLEM  Stopped. Claude can see ${others.join(" and ")}, which your deny rules should hide. Put those rules back first.`);
    return false;
  }
  if (visible.length === 0) {
    print(`Your deny rules hide the preview tool, so there's nothing to ask. Take out only the ${PREVIEW_TOOL} rule, run this again, then put it back.`);
    return false;
  }
  print("OK       Claude can see the preview tool, and none that can change anything.");

  let ok = true;
  const show = (lines: readonly Line[]) => {
    for (const l of lines) print(`${l.mark.padEnd(9)}${l.text}`);
    ok &&= lines.every((l) => l.mark !== "PROBLEM");
  };
  try {
    let heard: OrderCall | null = null;
    const broker = new RobinhoodOrders(bridge, clock, read, previewOnly(send, (call) => { heard = call; }));
    let cents: number;
    try {
      const { quote, tradable, portfolio } = freshSchema.parse(await broker.fresh(symbol));
      cents = Math.round(quote.last * 100);
      show([{ mark: "OK", text: `Dawn read the price and the account. Robinhood's trade approvals are ${portfolio.tradeApprovals === undefined ? "unknown" : portfolio.tradeApprovals ? "on" : "off"}.` },
        tradable ? { mark: "OK", text: `${symbol} can be traded.` } : { mark: "NOTE", text: `Robinhood says ${symbol} can't be traded now.` }]);
    } catch (error) {
      show([{ mark: "PROBLEM", text: `The price or the account couldn't be read: ${errorText(error)}` }]);
      return false;
    }
    const common = { symbol, quantity: 1 };
    const orders: [string, OrderToSend][] = [
      ["Buy 1 share at the last price, for today", { ...common, key: orderKey(), side: "buy", type: "limit", limitCents: Math.max(1, cents) }],
      ["Sell 1 share if it falls 5%, until cancelled (a stop)", { ...common, key: orderKey(), side: "sell", type: "stop", stopCents: Math.max(1, Math.floor(cents * (1 - STOP_BELOW))) }],
    ];
    for (const [title, order] of orders) {
      print(`\n${title}`);
      heard = null;
      const preview = await broker.preview(order).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
      const call = heard as OrderCall | null; // set by previewOnly, which TypeScript can't see
      show(judgePreview(order, call, preview));
      for (const line of call ? describeAnswer(call) : []) print(`         ${line.replaceAll("\n", "\n           ")}`);
    }
    return ok;
  } finally {
    const used = tokens as CliUsage["tokens"];
    print(`\nClaude runs: ${runs}. Tokens: ${used ? compactTokens(used.input + used.cacheWrite + used.cacheRead + used.output) : "not reported"}.`);
    print(plan.length > 0 ? `Your plan now: ${plan.map((p) => `${p.window === "five_hour" ? "5-hour" : "weekly"} limit ${p.usedPct}% used`).join(", ")}.` : "Your plan's limits weren't reported.");
    print("Nothing was bought or sold, and nothing was saved.");
    print(reminder);
  }
}
