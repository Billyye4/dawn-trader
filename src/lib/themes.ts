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

// The logo's colors can be chosen separately from the app theme. "theme" means
// the logo follows the app theme; any other choice paints the sun and glow in
// that palette whatever the theme. The horizon always uses the theme's ink so
// it stays readable on the background.
export const LOGOS = [
  { id: "theme", name: "Match theme" },
  ...THEMES,
  { id: "mono", name: "Monochrome" },
] as const;

export type LogoId = (typeof LOGOS)[number]["id"];

export const DEFAULT_THEME: ThemeId = "honey";
export const DEFAULT_MODE: ModeId = "system";
export const DEFAULT_LOGO: LogoId = "theme";

export const THEME_STORAGE_KEY = "dawn-theme";
export const MODE_STORAGE_KEY = "dawn-mode";
export const LOGO_STORAGE_KEY = "dawn-logo";

const THEME_IDS: readonly string[] = THEMES.map((t) => t.id);
const LOGO_IDS: readonly string[] = LOGOS.map((l) => l.id);
// Logo choices that set a data-logo attribute; "theme" sets none.
const LOGO_OVERRIDE_IDS: readonly string[] = LOGO_IDS.filter((id) => id !== "theme");

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && THEME_IDS.includes(value);
}

export function isModeId(value: unknown): value is ModeId {
  return value === "system" || value === "light" || value === "dark";
}

export function isLogoId(value: unknown): value is LogoId {
  return typeof value === "string" && LOGO_IDS.includes(value);
}

/**
 * Sets data-theme, data-mode, and data-logo on <html> from localStorage before
 * first paint. Only known values are applied, so a tampered storage entry can't
 * inject arbitrary attribute values. "system" mode means no data-mode
 * attribute, which lets prefers-color-scheme decide; "theme" logo means no
 * data-logo attribute, so the logo follows the theme.
 */
export const themeScript = `(function(){try{var d=document.documentElement,s=localStorage,t=s.getItem(${JSON.stringify(
  THEME_STORAGE_KEY,
)}),m=s.getItem(${JSON.stringify(MODE_STORAGE_KEY)}),l=s.getItem(${JSON.stringify(
  LOGO_STORAGE_KEY,
)});if(${JSON.stringify(THEME_IDS)}.indexOf(t)>-1)d.setAttribute("data-theme",t);if(m==="light"||m==="dark")d.setAttribute("data-mode",m);if(${JSON.stringify(
  LOGO_OVERRIDE_IDS,
)}.indexOf(l)>-1)d.setAttribute("data-logo",l)}catch(e){}})()`;
