// Which stocks tend to rise and fall together, for the checklist's limit on
// how much of the account one theme may be. "Stock theme" throughout, because
// a theme on its own is Dawn's colors (src/lib/themes.ts).
//
// The themes are a fixed list, so a typo can't split one in two. Adding one
// means editing this file. The ids are stored, so never rename or reuse one.

export const STOCK_THEMES = [
  { id: "ai-chips", name: "AI and chips" },
  { id: "big-tech", name: "Big tech" },
  { id: "software", name: "Software" },
  { id: "banks", name: "Banks and payments" },
  { id: "energy", name: "Energy" },
  { id: "everyday", name: "Everyday spending" },
  { id: "health", name: "Health" },
  { id: "defense", name: "Defense" },
  { id: "cars", name: "Cars" },
  { id: "index-funds", name: "Index funds" },
  { id: "other", name: "Other" },
] as const;

export type StockThemeId = (typeof STOCK_THEMES)[number]["id"];

const NAMES: ReadonlyMap<string, string> = new Map(STOCK_THEMES.map((t) => [t.id, t.name]));
export const isStockTheme = (id: string): id is StockThemeId => NAMES.has(id);
export const stockThemeName = (id: StockThemeId): string => NAMES.get(id)!;

/**
 * The starting list, agreed 2026-12-29. Source: a judgment of what each company
 * does, checked against how the stocks' daily prices moved together over the
 * year before. Whether they made money was never looked at. A correction in
 * Settings always wins over this. A stock missing here has no theme until you
 * set one. ANT is missing on purpose: Dawn's data doesn't say what it does.
 */
export const STARTING_LIST: Readonly<Partial<Record<StockThemeId, readonly string[]>>> = {
  "ai-chips": ["AMD", "MRVL", "MU", "NVDA", "ORCL", "SNDK"],
  "big-tech": ["AAPL", "AMZN", "GOOGL", "META", "MSFT"],
  software: ["CRM", "INTU"],
  banks: ["AXP", "BAC", "GS", "WFC"],
  energy: ["CVX", "XOM"],
  everyday: ["COST", "HD", "KO", "MCD", "PG", "PM", "WMT"],
  health: ["LLY"],
  defense: ["RTX"],
  cars: ["TSLA"],
  "index-funds": ["SPY"],
};

export const STARTING_THEMES: ReadonlyMap<string, StockThemeId> = new Map(
  STOCK_THEMES.flatMap(({ id }) => (STARTING_LIST[id] ?? []).map((symbol) => [symbol, id] as const)),
);
