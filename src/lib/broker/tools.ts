// Robinhood MCP tools Dawn may use, by purpose. Anything not listed here is
// never called: banking, crypto, options, watchlist and alert changes, trade
// approvals, and every write except the order tools.
//
// The full tool list is in ARCHITECTURE.md, "MCP tool inventory". Re-check these
// lists whenever Robinhood changes its tools.

/** The server name used in `claude mcp add`. Tool names are mcp__<server>__<tool>. */
export const SERVER = "robinhood-trading";

/** Read-only tools for ingest and the agent. */
export const READ_TOOLS = [
  "get_accounts",
  "get_portfolio",
  "get_equity_positions",
  "get_equity_quotes",
  "get_equity_historicals",
  "get_equity_tradability",
  "get_equity_orders",
  "get_index_quotes",
  "get_index_historicals",
] as const;

/**
 * Order tools, for the phase 5 executor only. The bridge refuses them until
 * the executor and its checklist exist.
 */
export const ORDER_TOOLS = ["review_equity_order", "place_equity_order", "cancel_equity_order"] as const;

export type ReadTool = (typeof READ_TOOLS)[number];

export function isReadTool(tool: string): tool is ReadTool {
  return (READ_TOOLS as readonly string[]).includes(tool);
}

export function mcpToolName(tool: string): string {
  return `mcp__${SERVER}__${tool}`;
}
