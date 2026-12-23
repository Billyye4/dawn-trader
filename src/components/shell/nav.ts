import {
  ChartColumn,
  ChartLine,
  ClipboardPen,
  Funnel,
  House,
  Inbox,
  Layers,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  type LucideIcon,
} from "lucide-react";

// The dock's screens, in order (docs/DESIGN.md, "Layout").

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
}

export const NAV: readonly NavItem[] = [
  { href: "/", label: "Today", icon: House },
  { href: "/inbox", label: "Inbox", icon: Inbox },
  { href: "/picks", label: "Picks", icon: ClipboardPen },
  { href: "/markets", label: "Markets", icon: ChartLine },
  { href: "/screener", label: "Screener", icon: Funnel },
  { href: "/positions", label: "Positions", icon: Layers },
  { href: "/stats", label: "Stats", icon: ChartColumn },
  { href: "/agent", label: "Agent", icon: Sparkles },
  { href: "/audit", label: "Audit", icon: ShieldCheck },
  { href: "/settings", label: "Settings", icon: SlidersHorizontal },
];

/** Whether a nav item is the current screen. Today only matches "/" itself. */
export function isCurrent(href: string, pathname: string): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}
