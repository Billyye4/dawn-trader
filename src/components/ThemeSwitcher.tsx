"use client";

import { useId, useLayoutEffect, useSyncExternalStore } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DEFAULT_LOGO,
  DEFAULT_MODE,
  DEFAULT_THEME,
  LOGO_STORAGE_KEY,
  LOGOS,
  MODE_STORAGE_KEY,
  MODES,
  THEME_STORAGE_KEY,
  THEMES,
  isLogoId,
  isModeId,
  isThemeId,
  type LogoId,
  type ModeId,
  type ThemeId,
} from "@/lib/themes";

// The source of truth on screen is the data-theme / data-mode / data-logo attributes on
// <html>, set before first paint by the inline script in the root layout.
// This component subscribes to those attributes instead of keeping its own
// copy, so it can never disagree with what's displayed.

const SERVER_SNAPSHOT = `${DEFAULT_THEME}|${DEFAULT_MODE}|${DEFAULT_LOGO}`;

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-mode", "data-logo"],
  });
  return () => observer.disconnect();
}

function getSnapshot(): string {
  const root = document.documentElement;
  const theme = root.getAttribute("data-theme");
  const mode = root.getAttribute("data-mode");
  const logo = root.getAttribute("data-logo");
  return `${isThemeId(theme) ? theme : DEFAULT_THEME}|${isModeId(mode) ? mode : DEFAULT_MODE}|${
    isLogoId(logo) ? logo : DEFAULT_LOGO
  }`;
}

function getServerSnapshot(): string {
  return SERVER_SNAPSHOT;
}

// localStorage can be unavailable (private windows, blocked site data), so
// every access is guarded; the choice then applies for this page view only.
function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not persisted.
  }
}

function applyTheme(theme: ThemeId) {
  document.documentElement.setAttribute("data-theme", theme);
}

function applyMode(mode: ModeId) {
  const root = document.documentElement;
  if (mode === "system") root.removeAttribute("data-mode");
  else root.setAttribute("data-mode", mode);
}

function applyLogo(logo: LogoId) {
  const root = document.documentElement;
  if (logo === "theme") root.removeAttribute("data-logo");
  else root.setAttribute("data-logo", logo);
}

export function ThemeSwitcher() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const [theme, mode, logo] = snapshot.split("|") as [ThemeId, ModeId, LogoId];

  // In development, React's Strict Mode remount resets <html> to the
  // attributes it renders, clearing what the inline script set. Re-apply the
  // saved choice before paint. In production this changes nothing.
  useLayoutEffect(() => {
    const savedTheme = readStored(THEME_STORAGE_KEY);
    const savedMode = readStored(MODE_STORAGE_KEY);
    const savedLogo = readStored(LOGO_STORAGE_KEY);
    if (isThemeId(savedTheme)) applyTheme(savedTheme);
    if (isModeId(savedMode)) applyMode(savedMode);
    if (isLogoId(savedLogo)) applyLogo(savedLogo);
  }, []);

  const themeLabelId = useId();
  const modeLabelId = useId();
  const logoLabelId = useId();

  return (
    <div className="flex flex-wrap items-center gap-3 text-sm">
      <div className="flex items-center gap-2">
        <span id={themeLabelId} className="text-muted-foreground">
          Theme
        </span>
        <Select
          value={theme}
          onValueChange={(next) => {
            if (!isThemeId(next)) return;
            applyTheme(next);
            store(THEME_STORAGE_KEY, next);
          }}
        >
          <SelectTrigger aria-labelledby={themeLabelId} className="min-w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {THEMES.map((t) => (
              <SelectItem key={t.id} value={t.id}>
                {t.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex items-center gap-2">
        <span id={modeLabelId} className="text-muted-foreground">
          Mode
        </span>
        <Select
          value={mode}
          onValueChange={(next) => {
            if (!isModeId(next)) return;
            applyMode(next);
            store(MODE_STORAGE_KEY, next);
          }}
        >
          <SelectTrigger aria-labelledby={modeLabelId} className="min-w-28">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {MODES.map((m) => (
              <SelectItem key={m.id} value={m.id}>
                {m.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex items-center gap-2">
        <span id={logoLabelId} className="text-muted-foreground">
          Logo
        </span>
        <Select
          value={logo}
          onValueChange={(next) => {
            if (!isLogoId(next)) return;
            applyLogo(next);
            store(LOGO_STORAGE_KEY, next);
          }}
        >
          <SelectTrigger aria-labelledby={logoLabelId} className="min-w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {LOGOS.map((l) => (
              <SelectItem key={l.id} value={l.id}>
                {l.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}
