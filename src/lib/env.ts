import { z } from "zod";

// Every environment variable the app reads is declared here, so a missing or
// malformed value fails loudly at startup instead of deep inside a request.
// Keep .env.example in step with this schema.
export const envSchema = z.object({
  DATABASE_URL: z
    .string()
    .startsWith("file:", { message: "DATABASE_URL must be a SQLite file: URL" }),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  // Where the worker gets market data. "fake" is for demo databases only.
  DAWN_PROVIDER: z.enum(["robinhood", "fake"]).default("robinhood"),
  // The Claude CLI command, if `claude` isn't on PATH.
  DAWN_CLAUDE_BIN: z.string().min(1).optional(),
  // Model alias for bridge runs. The model only relays tool calls, so the cheapest works.
  DAWN_BRIDGE_MODEL: z.string().min(1).optional(),
  // Bridge runs start only the Robinhood server and send a minimal prompt. "false"
  // restores the CLI's full setup, in case it can't find the Robinhood sign-in that way.
  // cli-bridge.ts reads it itself, with the same rule.
  DAWN_BRIDGE_LEAN: z.enum(["true", "false"]).default("true").transform(v => v === "true"),
  // Phase 4 research agent: off unless "true"; always off on a demo database.
  DAWN_AGENT_ENABLED: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  /** Research mode: when no stock passes the backtest gate, the agent picks from those that pass the screen only (docs/research/agent-research-mode-v2.md). */
  DAWN_AGENT_RESEARCH_MODE: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  DAWN_AGENT_MODEL: z.string().min(1).default("sonnet"),
  DAWN_AGENT_MONTHLY_USD: z.coerce.number().finite().positive().max(1000).default(10),
  DAWN_AGENT_MAX_RUN_USD: z.coerce.number().finite().positive().max(50).default(0.5),
  // Phase 5 hard ceilings: no setting in the app can go above them. Read once at
  // startup; raising one means editing .env and restarting. While either is
  // unset, the checklist approves no entry.
  DAWN_MAX_ORDER_USD: z.coerce.number().finite().positive().max(1_000_000).optional(),
  DAWN_MAX_DAILY_ORDER_USD: z.coerce.number().finite().positive().max(1_000_000).optional(),
  // Where nightly backups go. Default: a Dawn folder in your home directory. Keep it outside the repo.
  DAWN_BACKUP_DIR: z.string().min(1).optional(),
});

export type Env = z.infer<typeof envSchema>;

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment: ${problems}`);
  }
  return result.data;
}

export const env = parseEnv(process.env);

/**
 * Demo databases hold generated prices (`npm run demo`). Anything that shows or
 * mixes prices checks this, so generated data can't pass for real data.
 */
export function isDemoDatabase(databaseUrl: string): boolean {
  return /demo/i.test(databaseUrl);
}
