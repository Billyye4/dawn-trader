// Robinhood MCP tools Dawn may use, by purpose. Dawn calls only READ_TOOLS and,
// from phase 5, ORDER_TOOLS. It never calls banking, crypto, options, watchlist
// and alert changes, trade approval decisions, or any other write. It does read
// the trade approval setting, to show whether Robinhood holds orders for you.
//
// The full tool list is in ARCHITECTURE.md, "MCP tool inventory". Re-check these
// lists whenever Robinhood changes its tools.

/** The server name used in `claude mcp add`. Tool names are mcp__<server>__<tool>. */
export const SERVER = "robinhood-trading";

/** The server's URL, for the bridge's own --mcp-config (see cli-bridge.ts). */
export const SERVER_URL = "https://agent.robinhood.com/mcp/trading";

/** Read-only tools for ingest. (The agent never gets Robinhood tools; it reads Dawn's database.) */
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
  "get_trade_approval_setting",
  "get_earnings_calendar",
] as const;

/**
 * Order tools, for the order executor only (robinhood-orders.ts, which so far
 * only the preview command uses, for previews). Only the bridge's order run accepts them; reads refuse them.
 */
export const ORDER_TOOLS = ["review_equity_order", "place_equity_order", "cancel_equity_order"] as const;

/** Reads Dawn doesn't use (yet). Hidden from the model, but not denied. */
export const UNUSED_READ_TOOLS = [
  "get_advanced_orders",
  "get_alert_log",
  "get_alerts",
  "get_crypto_account_onboarding_info",
  "get_crypto_orders",
  "get_crypto_positions",
  "get_crypto_quotes",
  "get_crypto_tax_lots",
  "get_currency_pairs",
  "get_earnings_results",
  "get_equity_analyst_ratings",
  "get_equity_fundamentals",
  "get_equity_price_book",
  "get_equity_tax_lots",
  "get_equity_technical_indicators",
  "get_financials",
  "get_indexes",
  "get_legend_chart_values",
  "get_legend_charts",
  "get_legend_custom_indicators",
  "get_legend_drawings",
  "get_legend_indicator_catalog",
  "get_legend_indicators",
  "get_legend_layouts",
  "get_legend_script_reference",
  "get_limited_margin_upgrade_info",
  "get_option_chains",
  "get_option_historicals",
  "get_option_instruments",
  "get_option_level_upgrade_info",
  "get_option_orders",
  "get_option_positions",
  "get_option_quotes",
  "get_option_watchlist",
  "get_pnl_trade_history",
  "get_politician_trades",
  "get_popular_watchlists",
  "get_realized_pnl",
  "get_scanner_datapoints",
  "get_scanner_filter_specs",
  "get_scans",
  "get_sec_filing",
  "get_sec_filing_facts",
  "get_sec_filing_facts_catalog",
  "get_sec_filing_index",
  "get_trade_approvals",
  "get_watchlist_items",
  "get_watchlists",
  "preview_scan",
  "run_scan",
  "search",
] as const;

/** Banking and credit card reads. Dawn never uses them. */
export const BANKING_TOOLS = [
  "get_bank_accounts",
  "get_banking_transactions",
  "get_credit_card_account",
  "get_credit_transactions",
] as const;

/**
 * Every write tool except Dawn's equity order tools: other order types, trade
 * approval decisions, and watchlist, alert, scanner and chart changes.
 */
export const OTHER_WRITE_TOOLS = [
  "place_advanced_order",
  "place_crypto_order",
  "place_option_order",
  "cancel_advanced_order",
  "cancel_crypto_order",
  "cancel_option_exercise",
  "cancel_option_order",
  "review_advanced_order",
  "review_option_order",
  "exercise_option",
  "preview_crypto_order",
  "decline_trade_approval",
  "add_to_watchlist",
  "add_option_to_watchlist",
  "remove_from_watchlist",
  "remove_option_from_watchlist",
  "create_watchlist",
  "update_watchlist",
  "follow_watchlist",
  "unfollow_watchlist",
  "create_alert",
  "update_alert",
  "delete_alert",
  "mark_alerts_read",
  "create_scan",
  "update_scan_config",
  "update_scan_filters",
  "add_legend_drawing",
  "add_legend_indicator",
  "create_legend_custom_indicator",
  "update_legend_custom_indicator",
  "update_legend_drawing",
  "update_legend_indicator",
  "remove_legend_indicator",
  "delete_legend_drawing",
  "set_legend_chart_settings",
] as const;

/**
 * Tools no Claude session on this machine should ever use: the managed-settings
 * lock (scripts/make-managed-settings.ts) denies these. ORDER_TOOLS are left out
 * because the phase 5 executor needs them; your user deny rules cover those.
 */
export const LOCKED_TOOLS = [...BANKING_TOOLS, ...OTHER_WRITE_TOOLS] as const;

/**
 * Every other tool on the server. The bridge passes these to --disallowedTools so
 * their definitions are never sent to the model; it needs only the tools a run
 * calls. scripts/probe-robinhood.ts reports any server tool that is in none of
 * READ_TOOLS, ORDER_TOOLS and HIDDEN_TOOLS.
 */
export const HIDDEN_TOOLS = [...UNUSED_READ_TOOLS, ...LOCKED_TOOLS] as const;

export type ReadTool = (typeof READ_TOOLS)[number];

export function isReadTool(tool: string): tool is ReadTool {
  return (READ_TOOLS as readonly string[]).includes(tool);
}

export function isOrderTool(tool: string): boolean {
  return (ORDER_TOOLS as readonly string[]).includes(tool);
}

export function mcpToolName(tool: string): string {
  return `mcp__${SERVER}__${tool}`;
}
