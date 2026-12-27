import { z } from "zod";

// What a Claude CLI run says about its own usage: the tokens it used, and how
// much of the plan's 5-hour and weekly limits is gone. Both come from the CLI's
// line-by-line output (--output-format stream-json).
//
// That output also carries the conversation, which can hold account data. So
// lines are read one at a time and dropped: only the final result line, the
// usage numbers and whether any tool was called are kept.

export interface TokenCount {
  /** New input, read for the first time. */
  input: number;
  /** Input saved for reuse. */
  cacheWrite: number;
  /** Saved input read again. */
  cacheRead: number;
  output: number;
}

export const NO_TOKENS: TokenCount = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };

/** Adds two counts. Unknown plus anything is unknown, so a partial count never passes for a full one. */
export function addTokens(a: TokenCount | null, b: TokenCount | null): TokenCount | null {
  if (a === null || b === null) return null;
  return { input: a.input + b.input, cacheWrite: a.cacheWrite + b.cacheWrite, cacheRead: a.cacheRead + b.cacheRead, output: a.output + b.output };
}

/** Splits a count in two that add up to it exactly; the first gets the odd token. */
export function halveTokens(t: TokenCount | null): [TokenCount | null, TokenCount | null] {
  if (t === null) return [null, null];
  const half = { input: Math.floor(t.input / 2), cacheWrite: Math.floor(t.cacheWrite / 2), cacheRead: Math.floor(t.cacheRead / 2), output: Math.floor(t.output / 2) };
  return [
    { input: t.input - half.input, cacheWrite: t.cacheWrite - half.cacheWrite, cacheRead: t.cacheRead - half.cacheRead, output: t.output - half.output },
    half,
  ];
}

/** The plan's two limits, by the CLI's names for them. */
export const PLAN_WINDOWS = ["five_hour", "seven_day"] as const;
export type PlanWindow = (typeof PLAN_WINDOWS)[number];

export interface PlanReading {
  window: PlanWindow;
  /** Percent of the limit used, to a tenth. It can pass 100. */
  usedPct: number;
  resetsAt: Date;
  readAt: Date;
}

export interface CliUsage {
  /** null when the run didn't report its tokens. */
  tokens: TokenCount | null;
  /** The last reading of each limit; empty when the run reported none. */
  plan: PlanReading[];
}

/** Longer lines are skipped. A result line is far shorter; only tool results could reach this. */
export const MAX_LINE = 2_000_000;
/** A reset further away than this isn't one of these limits', so the reading isn't used. */
const MAX_RESET_MS = 8 * 24 * 60 * 60 * 1000;

const count = z.number().int().nonnegative();
const usageSchema = z.object({
  input_tokens: count, cache_creation_input_tokens: count, cache_read_input_tokens: count, output_tokens: count,
});
const modelUsageSchema = z.record(z.string(), z.object({
  inputTokens: count, cacheCreationInputTokens: count, cacheReadInputTokens: count, outputTokens: count,
}));
/** `utilization` is a share: 0.08 is 8%. A value over 2 would mean the scale changed, so it isn't used. */
const windowSchema = z.object({ utilization: z.number().min(0).max(2), resetsAt: z.number().positive() });

/** The whole run's tokens: every model it used, or the main one when there's no breakdown. */
function tokensOf(result: Record<string, unknown>): TokenCount | null {
  const models = modelUsageSchema.safeParse(result.modelUsage);
  if (models.success && Object.keys(models.data).length > 0) {
    return Object.values(models.data).reduce<TokenCount>((n, m) => ({
      input: n.input + m.inputTokens, cacheWrite: n.cacheWrite + m.cacheCreationInputTokens,
      cacheRead: n.cacheRead + m.cacheReadInputTokens, output: n.output + m.outputTokens,
    }), NO_TOKENS);
  }
  const usage = usageSchema.safeParse(result.usage);
  if (!usage.success) return null;
  return {
    input: usage.data.input_tokens, cacheWrite: usage.data.cache_creation_input_tokens,
    cacheRead: usage.data.cache_read_input_tokens, output: usage.data.output_tokens,
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Reads one run's output as it arrives. The plan percentages aren't in Claude's
 * documentation (found 2026-12-23), so anything missing or odd means "not
 * reported": it never fails the run and is never guessed.
 */
export class CliOutputReader {
  private buffer = "";
  /** Inside a line longer than MAX_LINE, until its end. */
  private skipping = false;
  private line: string | null = null;
  private tokens: TokenCount | null = null;
  private readonly plan = new Map<PlanWindow, PlanReading>();
  /** Whether the log began, and said anything. Without both, an empty log proves nothing. */
  private started = false;
  private spoke = false;
  /** A tool was called, or a line that might have said so couldn't be read. */
  private maybeCalled = false;

  constructor(private readonly now: () => Date = () => new Date()) {}

  push(chunk: string): void {
    const parts = chunk.split("\n");
    for (const [i, part] of parts.entries()) {
      if (!this.skipping) {
        if (this.buffer.length + part.length > MAX_LINE) {
          this.buffer = "";
          this.skipping = true;
          this.maybeCalled = true;
        } else {
          this.buffer += part;
        }
      }
      if (i < parts.length - 1) this.endLine();
    }
  }

  private endLine(): void {
    const line = this.buffer; // empty after a line that was too long
    this.buffer = "";
    this.skipping = false;
    this.take(line.trim());
  }

  private take(line: string): void {
    if (line === "") return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      event = null;
    }
    if (!isObject(event)) {
      this.maybeCalled = true;
      return;
    }
    this.watchForCalls(event);
    if (event.type === "result") {
      this.line = line;
      this.tokens = tokensOf(event);
    } else if (event.type === "rate_limit_event") {
      this.takePlan(event);
    }
  }

  /** Every call shows as a block in a message, blocked ones too (checked 2026-12-25). */
  private watchForCalls(event: Record<string, unknown>): void {
    if (event.type === "system") {
      if (event.subtype === "init") this.started = true;
      if (event.subtype === "permission_denied") this.maybeCalled = true;
    }
    if (event.type !== "assistant" && event.type !== "user") return;
    if (event.type === "assistant") this.spoke = true;
    const blocks = isObject(event.message) ? event.message.content : undefined;
    // Only words and thoughts are surely not a call.
    if (!Array.isArray(blocks) || blocks.some((b) => !isObject(b) || (b.type !== "text" && b.type !== "thinking"))) this.maybeCalled = true;
  }

  /**
   * True only if the whole log is there and shows no tool call. Anything
   * missing, unreadable or odd means false: a call may have been made.
   */
  provesNoCall(): boolean {
    return this.result() !== null && this.started && this.spoke && !this.maybeCalled;
  }

  private takePlan(event: Record<string, unknown>): void {
    const info = event.rate_limit_info;
    const windows = isObject(info) && isObject(info.unifiedWindows) ? info.unifiedWindows : {};
    const readAt = this.now();
    for (const window of PLAN_WINDOWS) {
      const parsed = windowSchema.safeParse(windows[window]);
      if (!parsed.success) continue;
      const resetsAt = new Date(parsed.data.resetsAt * 1000);
      const away = resetsAt.getTime() - readAt.getTime();
      if (!(away > 0 && away <= MAX_RESET_MS)) continue;
      this.plan.set(window, { window, usedPct: Math.round(parsed.data.utilization * 1000) / 10, resetsAt, readAt });
    }
  }

  /** The run's result line, or null if it never came. Call it once the output has ended. */
  result(): string | null {
    if (this.buffer || this.skipping) this.endLine();
    return this.line;
  }

  /** What the run reported so far, which for a run that was cut off may be only the plan. */
  usage(): CliUsage {
    if (this.buffer || this.skipping) this.endLine();
    return { tokens: this.tokens, plan: PLAN_WINDOWS.flatMap((w) => this.plan.get(w) ?? []) };
  }
}
