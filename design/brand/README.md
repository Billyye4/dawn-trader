# Dawn brand

The mark is a sun two-thirds risen, with a halo, above a solid horizon, and ripples of light on the water below. The sun never touches the horizon and the horizon is never broken.

## Files

These files use the default theme, Honey harbor. Inside the app, the logo is the `DawnLogo` component (`src/components/DawnLogo.tsx`), which takes its colors from the active theme.

| File | Use |
|---|---|
| `dawn-logo.svg` / `dawn-logo-dark.svg` | Mark and wordmark, for light and dark backgrounds (README, docs) |
| `dawn-mark.svg` / `dawn-mark-dark.svg` | Mark only, transparent background |
| `dawn-icon.svg` | App icon on the night background, for large sizes (Electron, docs) |
| `dawn-icon-16.svg` | Compact icon without the halo, hand-tuned for 16px; also `src/app/icon.svg`, the browser favicon |

## Themes

The app ships four themes, each with light and dark modes. Colors are defined once, in `src/app/globals.css`, as `--dawn-*` tokens. The sun shape and the profit and loss colors are the same in every theme.

| Theme | Sun | Glow (light / dark) | Ink (light / dark) | Canvas (light / dark) |
|---|---|---|---|---|
| Honey harbor (default) | `#FFB000` | `#FFC94D` / `#FFD166` | `#0B3954` / `#E1EEF7` | `#F8FAFC` / `#06141F` |
| Marigold graphite | `#F6B93B` | `#F2C55C` / `#F8D488` | `#2F3542` / `#ECEFF4` | `#F8F9FA` / `#121418` |
| Peach and plum | `#FF9F68` | `#F9A8C9` / `#FFC8DD` | `#3D1A4E` / `#F5E6F8` | `#FFF8FB` / `#1A0E22` |
| Dusk salmon | `#FF8A5B` | `#FFB4A2` | `#1D3557` / `#E8EEF6` | `#FAF8F6` / `#0C1626` |

Shared by all themes: gain `#15803D` / `#4ADE80`, loss `#B91C1C` / `#F87171`.

## Tokens

| Token | Use |
|---|---|
| `--dawn-sun` | The sun in the mark |
| `--dawn-glow` | Halo and ripples in the mark; soft highlights |
| `--dawn-accent` / `--dawn-on-accent` | Primary buttons and their text (Peach and plum uses a deeper peach in light mode) |
| `--dawn-ink` / `--dawn-muted` | Main and secondary text; the horizon line |
| `--dawn-canvas` / `--dawn-surface` / `--dawn-line` | Page background, cards, borders |
| `--dawn-gain` / `--dawn-loss` | Profit and loss, shared by every theme |
| `--dawn-logo-sun` / `--dawn-logo-glow` | The mark's sun and its halo and ripples. They follow the theme unless a separate logo palette is chosen |

The app uses shadcn/ui, whose color variables (`--background`, `--primary`, `--muted-foreground` and so on) are mapped onto these tokens in `globals.css`. So in Tailwind, use shadcn's names:

| Dawn token | Tailwind class |
|---|---|
| canvas | `bg-background` |
| surface | `bg-card`, `bg-popover` |
| ink | `text-foreground` |
| muted | `text-muted-foreground` |
| line | `border` (default border color) |
| accent / on-accent | `bg-primary` / `text-primary-foreground` |
| loss | `text-loss`, and `destructive` in shadcn components |
| gain, sun, glow | `text-gain`, `text-sun`, `text-glow` |

Focus rings use the sun color.

## Logo colors

The logo's colors can be chosen separately from the app theme, in the Logo setting: Match theme (the default), any of the four theme palettes, or Monochrome (ink and muted). The choice sets `data-logo` on `<html>`, which overrides `--dawn-logo-sun` and `--dawn-logo-glow`. The horizon always uses the theme's ink so it stays readable, and the theme previews always show each theme's own logo.

## Rules

- No theme's brand color may be green or red. Those mean profit and loss.
- The horizon is always one solid line, and the sun never overlaps it.
- Below 24px, use the compact mark without the halo.
- The wordmark is Geist, weight 500. Convert the text to outlines before using the logo outside the app or GitHub.
