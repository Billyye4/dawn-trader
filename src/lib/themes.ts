// Theme registry. The colors themselves live in src/app/globals.css; this file
// holds the names, defaults, and the pre-paint script that applies a saved choice.

export const THEMES = [
  { id: "honey", name: "Honey harbor" },
  { id: "marigold", name: "Marigold graphite" },
  { id: "peach", name: "Peach and plum" },
  { id: "salmon", name: "Dusk salmon" },
] as const;

export type ThemeId = (typeof THEMES)[number]["id"];

export const MODES = [
  { id: "system", name: "System" },
  { id: "light", name: "Light" },
  { id: "dark", name: "Dark" },
] as const;

export type ModeId = (typeof MODES)[number]["id"];

export const DEFAULT_THEME: ThemeId = "honey";
export const DEFAULT_MODE: ModeId = "system";

export const THEME_STORAGE_KEY = "dawn-theme";
export const MODE_STORAGE_KEY = "dawn-mode";

const THEME_IDS: readonly string[] = THEMES.map((t) => t.id);

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && THEME_IDS.includes(value);
}

export function isModeId(value: unknown): value is ModeId {
  return value === "system" || value === "light" || value === "dark";
}

/**
 * Sets data-theme and data-mode on <html> from localStorage before first paint.
 * Only known values are applied, so a tampered storage entry can't inject
 * arbitrary attribute values. "system" mode means no data-mode attribute,
 * which lets prefers-color-scheme decide.
 */
export const themeScript = `(function(){try{var d=document.documentElement,t=localStorage.getItem(${JSON.stringify(
  THEME_STORAGE_KEY,
)}),m=localStorage.getItem(${JSON.stringify(MODE_STORAGE_KEY)});if(${JSON.stringify(
  THEME_IDS,
)}.indexOf(t)>-1)d.setAttribute("data-theme",t);if(m==="light"||m==="dark")d.setAttribute("data-mode",m)}catch(e){}})()`;
