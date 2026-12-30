// The categories on Settings. Each has its own address, so other pages can link
// straight to the right one.

export const SETTINGS_TABS = ["general", "safety", "limits", "themes"] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

export const SETTINGS_TAB_LABEL: Record<SettingsTab, string> = {
  general: "General",
  safety: "Safety",
  limits: "Risk limits",
  themes: "Stock themes",
};

export const isSettingsTab = (value: unknown): value is SettingsTab => SETTINGS_TABS.includes(value as SettingsTab);

/** The address of a category, or of one panel in it, by the panel's id. */
export const settingsHref = (tab: SettingsTab, panel?: string) => `/settings${tab === "general" ? "" : `?tab=${tab}`}${panel ? `#${panel}` : ""}`;
