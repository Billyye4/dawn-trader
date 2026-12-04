"use client";

import { useLayoutEffect, useSyncExternalStore } from "react";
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

  const selectClass =
    "rounded-md border border-line bg-surface px-2 py-1 text-sm text-ink focus:outline-2 focus:outline-accent";

  return (
    <div className="flex flex-wrap items-center gap-3 text-sm">
      <label className="flex items-center gap-2">
        <span className="text-muted">Theme</span>
        <select
          className={selectClass}
          value={theme}
          onChange={(e) => {
            const next = e.target.value;
            if (!isThemeId(next)) return;
            applyTheme(next);
            store(THEME_STORAGE_KEY, next);
          }}
        >
          {THEMES.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-2">
        <span className="text-muted">Mode</span>
        <select
          className={selectClass}
          value={mode}
          onChange={(e) => {
            const next = e.target.value;
            if (!isModeId(next)) return;
            applyMode(next);
            store(MODE_STORAGE_KEY, next);
          }}
        >
          {MODES.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
