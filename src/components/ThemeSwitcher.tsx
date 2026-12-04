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
  DEFAULT_MODE,
  DEFAULT_THEME,
  MODE_STORAGE_KEY,
  MODES,
  THEME_STORAGE_KEY,
  THEMES,
  isModeId,
  isThemeId,
  type ModeId,
  type ThemeId,
} from "@/lib/themes";

// The source of truth on screen is the data-theme / data-mode attributes on
// <html>, set before first paint by the inline script in the root layout.
// This component subscribes to those attributes instead of keeping its own
// copy, so it can never disagree with what's displayed.

const SERVER_SNAPSHOT = `${DEFAULT_THEME}|${DEFAULT_MODE}`;

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-mode"],
  });
  return () => observer.disconnect();
}

function getSnapshot(): string {
  const root = document.documentElement;
  const theme = root.getAttribute("data-theme");
  const mode = root.getAttribute("data-mode");
  return `${isThemeId(theme) ? theme : DEFAULT_THEME}|${isModeId(mode) ? mode : DEFAULT_MODE}`;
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

export function ThemeSwitcher() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const [theme, mode] = snapshot.split("|") as [ThemeId, ModeId];

  // In development, React's Strict Mode remount resets <html> to the
  // attributes it renders, clearing what the inline script set. Re-apply the
  // saved choice before paint. In production this changes nothing.
  useLayoutEffect(() => {
    const savedTheme = readStored(THEME_STORAGE_KEY);
    const savedMode = readStored(MODE_STORAGE_KEY);
    if (isThemeId(savedTheme)) applyTheme(savedTheme);
    if (isModeId(savedMode)) applyMode(savedMode);
  }, []);

  const themeLabelId = useId();
  const modeLabelId = useId();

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
    </div>
  );
}
