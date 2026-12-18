# Web design language

The web app follows the art direction of
[agent-orchestrator][upstream] (OrchestratorInc and its contributors,
[Apache License 2.0][license]): a dark-first, calm precision instrument.
Warm near-neutral graphite planes, colour only where it means something,
modest corners, compact type, motion that is quick and never decorative. The
links are pinned to the revision surveyed on 2026-12-18. Token values, the
type, icon, radius and motion scales, the filled-button recipe and the
overlay keyframes are adapted from its [design guide][design],
[tokens][tokens] and [renderer styles][styles]; see `NOTICE`.

This file holds the rules the web app follows and the values behind them.
[SPEC.md](SPEC.md) keeps the canonical markup of the V2 artboards; its token
section lists the current values. The code is `apps/web/src/ui/theme.css`
(tokens and both themes), `apps/web/src/ui/fonts.css` and the primitives in
`apps/web/src/ui/`.

## Rules (checked by `apps/web/test/design-guard.test.ts`)

| Rule | Never write | Write |
| --- | --- | --- |
| No ALL CAPS | `uppercase`, `text-transform: uppercase`, wide tracking for caps | Sentence case in the copy itself |
| No gradients | `bg-linear-*`, `bg-[radial-gradient(…)]`, a `background: …gradient()` | The surface stack and hairlines; a fade that clips content is a `mask-*` |
| No hover or press motion | `hover:scale-105`, `active:scale-95`, `hover:-translate-y-0.5` | Show hover and press with the surface (`hov`, `v2-raised`); controls never move |
| Tokens only (primitives) | `text-white`, `bg-zinc-800`, `border-black/25` | A theme colour: `text-ink`, `bg-surface-2`, `text-red`, `text-on-destructive` |
| Contrast (`theme-contrast.test.ts`) | a field stroke under 3:1 on its fill, a status hue under 4.5:1 as text | Values that pass on every surface, in both themes |
| Scales only (primitives) | `text-[15px]`, `rounded-[7px]` | `text-caption` … `text-heading`, `rounded-xs` … `rounded-lg` or a named radius |

The guard covers the whole of `apps/web/src` for the first three rules and
`apps/web/src/ui` for the last two. Files that broke a rule before it existed
are listed by name in the test (`KNOWN_DEBT`); a fix removes a file from the
list, nothing adds one. These rules also apply where the guard cannot see:
inline styles, sizes reaching a component through a prop, and opacity used to
dim a label (opacity is for state: disabled, pending, dragged).

Further rules from the reference that we follow by review:

- Text has three strengths: `ink` (foreground), `ink-2` (muted), `ink-3`
  (passive, at least 4.5:1 on every surface, dialogs included). `ink-4` is for
  disabled and decorative marks only. Never dim text with opacity.
- Colour is semantic and rare: status hues mark state, the accent marks the
  primary action, a selected state or progress. Never colour as the only
  signal: pair it with a word or a distinct glyph.
- Shadows are for transient layers only (menus, popovers, tooltips, dialogs).
  Filled controls get an inset bevel, never a lift or a glow. Panels and
  cards have no shadow.
- Borders are structure, not decoration: one hairline between peers, a
  stronger edge only where an interactive boundary needs it (form fields
  keep a 3:1 boundary).
- One primary action per region. A dialog with a footer Cancel has no corner
  close; Cancel is `variant="secondary"` and is always named Cancel.
- Sentence case everywhere a person reads or acts. Mono for code-like
  values (paths, branches, commands, aligned numbers), never for flavour.

## Themes

Dark is the default. `<html data-theme="light">` switches every token to the
light values; `color-scheme` follows, so native controls and scrollbars
match. Nothing sets the attribute yet: the theme preference (System, Light,
Dark) is a follow-up in the account settings, and a few feature files still
use raw white or black overlays that must move to tokens first.

## Tokens: old to new

Token names are unchanged so feature code keeps working; their values move.
Colours stay hex or rgba (the `/dev/ui` contrast sheet parses them; the PWA
manifest reads `--color-ground`).

### Surfaces, lines and ink

| Token (`--color-*`) | Before (dark) | Dark | Light | Reference role |
| --- | --- | --- | --- | --- |
| `ground` | `#0f1012` + ambient gradient | `#151413` | `#f5f4f3` | `--sidebar` |
| `panel` | `#16171a` | `#1c1b1a` | `#fbfaf9` | `--background` (canvas) |
| `surface` | `#1e1f23` | `#252423` | `#ffffff` | `--card` |
| `surface-2` | `#26272c` | `#2f2e2d` | `#f1f0ef` | `--secondary` |
| `surface-3` | `#2e3036` | `#3b3a39` | `#e5e4e3` | one step above secondary |
| `hover` | white 6% | `rgba(246,245,244,.07)` | `rgba(18,17,17,.06)` | `--color-interactive-hover` |
| `selected` | white 7% | `rgba(246,245,244,.11)` | `rgba(18,17,17,.09)` | `--color-interactive-active` |
| `field` | white 5% | white 4% | black 3% | `--input` |
| `badge` | white 8% | white 8% | black 6% | |
| `control-off` | `#3a3c43` | `#484746` | `#d5d4d3` | switch track |
| `line` | white 7% | white 7% | black 8% | `--border` |
| `line-strong` | white 12% | white 12% | black 14% | |
| `line-raised` | white 9% | white 5% | black 6% | overlay edge |
| `input-stroke` | `#72757d` | `#888785` | `#82817f` | ours: 3:1 field boundary on the field fill over any surface, dialogs included |
| `ink` | `#ececef` | `#f6f5f4` | `#121111` | `--foreground` |
| `ink-2` | `#b9bcc4` | `#a9a7a6` | `#5f5d5c` | `--muted-foreground` |
| `ink-3` | `#8d919a` | `#9c9b99` | `#6a6967` | `--color-text-passive`, raised to 4.5:1 on cards, menus and dialogs |
| `ink-4` | `#6c7079` | `#646361` | `#a6a4a2` | disabled only |
| `accent` (new) | — (`ink` was the fill) | `#e0dfde` | `#201f1e` | `--primary` |
| `on-light` | `#111214` | `#1c1b1a` | `#fbfaf9` | `--primary-foreground` (ink on the accent) |
| `on-destructive` (new) | — | `#ffffff` | `#ffffff` | text on the danger fill |
| `code-ink` | `#8fb8ff` | `#66a4de` | `#2f6da4` | `--color-text-markdown-code` |
| `code-bg` | `rgba(110,160,255,.1)` | `rgba(51,138,211,.16)` | `rgba(51,138,211,.12)` | `--color-chat-file-bg` |
| `link` / `link-hover` | `#a9c4ff` / `#d6e3ff` | `#66a4de` / `#88b8e5` | `#2f6da4` / `#295984` | markdown link |
| `focus` | `#7aa7ff` | `#878685` | `#8c8c8c` | `--ring` |
| `popover` | `rgba(36,37,42,.8)` + frost | `#30302f` opaque | `#ffffff` | `--popover` |
| `modal` | `rgba(30,31,35,.92)` + frost | `#30302f` opaque | `#ffffff` | `--popover` (dialogs share the menus' surface) |
| `veil` | `rgba(8,9,11,.45)` + 14px blur | `rgba(0,0,0,.24)`, no blur | `rgba(0,0,0,.14)` | `--color-scrim` |

`foreground`, `muted` and `passive` are new aliases of `ink`, `ink-2` and
`ink-3` under the reference's names.

### Status and semantic tones

| Token | Before | Dark | Light | Meaning |
| --- | --- | --- | --- | --- |
| `blue` = `status-working` | `#6aa5ff` | `#60a5fa` | `#2563eb` | working |
| `pink` = `status-validating` | `#f07ab8` | `#e58bb5` | `#9b4871` | validating, fixing CI |
| `orange` = `caution` = `status-in-review` | `#f2a43a` | `#f59e0b` | `#ad4f09` | review, waiting on the user |
| `green` = `success` = `status-ready` | `#45d08f` | `#4ade80` | `#137a3a` | ready, approved |
| `red` = `destructive` | `#f26d6d` | `#ff6f5c` | `#9d0006` | failure, danger, error text |
| `destructive-fill` (new) | — | `#cc241d` | `#9d0006` | the danger button's fill (white label 4.5:1 at rest, hover, press) |
| `violet` = `status-merged` | `#a58bff` | `#c084fc` | `#9333ea` | the orchestrator's identity, merged |
| `warning` = `status-needs-you` (new) | — | `#f57455` | `#b33e2b` | needs a human |

Every hue holds 4.5:1 as text on the panel, cards, `surface-2`, menus and
dialogs in both themes (`apps/web/test/theme-contrast.test.ts`), so some
differ from the reference: dark red and warning are lighter than its
`#fb4934` / `#f06445` (3.8:1 on a dialog), and light orange and green are
deeper than its `#d97706` / `#16a34a` (about 3:1 on the light canvas). The
danger button's fill is Gruvbox's neutral red `#cc241d`, one step deeper than
the reference's `#fb4934`, which gives its white label only 3.4:1.

### Elevation

| Token (`--shadow-*`) | Before | Now (dark) |
| --- | --- | --- |
| `panel` | inset highlight + `0 24px 60px` | `none` |
| `popover` | `0 18px 50px rgba(0,0,0,.55)` | `0 4px 12px -4px rgba(0,0,0,.14), 0 12px 32px -12px rgba(0,0,0,.32)` |
| `modal` | `0 30px 80px rgba(0,0,0,.6)` | `0 24px 56px -16px rgba(0,0,0,.32), 0 6px 16px -6px rgba(0,0,0,.18)` |
| `composer` | `0 8px 30px rgba(0,0,0,.25)` | `0 4px 12px -4px rgba(0,0,0,.14)` |
| `primary` (filled controls) | `inset 0 1px 0 #fff, 0 1px 2px rgba(0,0,0,.4)` | `inset 0 1px 0 rgba(255,255,255,.12), inset 0 -1px 0 rgba(0,0,0,.08), 0 1px 3px rgba(0,0,0,.01)` |
| `raised` (selected segment, knob) | `0 1px 2px rgba(0,0,0,.4)` | a softer inset bevel |

`--background-image-ambient` is `none`: `bg-ambient` paints the flat ground.

## Type

Geist for the interface and Geist Mono for code (SIL OFL 1.1), self-hosted
from the pinned `@fontsource-variable/geist` and `geist-mono` packages
(variable weight, latin and latin-ext, Geist italic). Weights: 400 for text,
500 for controls and selected rows, 600 for headings only.

| Token (`--text-*`) | Before | Now | Role |
| --- | --- | --- | --- |
| `caption` (new) | — | 11/14 | badges, counts, shortcuts |
| `label` (new), `meta` | 12/16 | 12/16 | metadata, helper copy |
| `control` (new), `secondary` | 13/18 | 13/18 | buttons, rows, tabs |
| `body` (new), `ui` | 14/20 | 14/20 | UI base |
| `chat` | 15/24 | 14/22 | chat prose |
| `subtitle` (new), `section` | 16/22 600 | 16/22 600 | dialog and section titles |
| `heading-sm` (new), `title` | 18/24 600 | 18/24 600 | empty-state and card titles |
| `heading` (new) | — | 22/28 600 | route-level title |
| `display` | 30/36 500 | 24/32 500 | the new-task greeting only |
| `mono` | 13/20 | 13/20 | code-like values |
| `code` | 12.5/20 | 12/20 | code blocks |
| `glyph` (new) | — | 10/16 | a mark inside a count badge, never a label |

Chrome text is 11, 12, 13 or 14px; titles 16, 18 or 22px. No half sizes.

## Icons

Decision: keep our `Icon` primitive and its Lucide-shaped set, restyled to
the reference's optical weight, rather than adopting
`@mynaui/icons-react`. Every feature already draws icons through `Icon` by
name, so the restyle reaches all of them with no feature edit and no new
dependency, and a name-to-Myna mapping would have changed every glyph's shape
at once for little gain.

- Stroke 1.5 (was 1.75) on the 24-unit box, round caps and joins,
  `currentColor`, never filled or multicolour.
- Sizes come from the scale: 12 (`size-icon-xs`, beside 11–12px text), 14
  (`size-icon-sm`, rows, menus, tabs), 16 (`size-icon-md`, icon buttons,
  toolbars, the top bar), 18 (`size-icon-lg`); 10 inside a badge and 24
  heading an empty state. `Icon` snaps any other requested size onto this
  scale (13–15 → 14, 17–21 → 18, larger → 24).
- An icon takes the strength of the label it sits with.

## Shape

| Token (`--radius-*`) | Before | Now |
| --- | --- | --- |
| `xs`, `sm`, `md`, `lg` | Tailwind defaults | 4, 6, 8, 10 |
| `panel` | 14 | 12 |
| `modal` | 16 | 14 |
| `card` | 12 | 10 |
| `popover` | 12 | 10 (rows 6 + padding 4) |
| `row` (new) | — | 6 (menu rows) |
| `composer` | 18 | 18 |
| `control`, `nav` | 8 | 8 |
| `chip` | 6 | 6 |
| `pill` | 999 | 999 |

Corners nest: an outer radius is the inner radius plus the gap between them.
Control heights: 24 (`h-control-xs`), 28 (`h-control-sm`), 32 (`h-control`,
the default), 34 (`h-control-lg`). Touch targets stay at least 40px on
phones.

## Motion

Every transition takes a step: `duration-quick` 80ms (exits, scrims),
`duration-fast` 120ms (hover, colour), `duration-normal` 150ms (menus, small
state changes), `duration-moderate` 200ms, `duration-slow` 250ms,
`duration-panel` 280ms (shell). Easing: `ease-out`
`cubic-bezier(0.23, 1, 0.32, 1)` for entries and exits, `ease-in-out`
`cubic-bezier(0.77, 0, 0.175, 1)` for things already on screen,
`--ease-drawer` for drawers. Overlays open with `animate-popover-in` /
`animate-modal-in` (fade and scale from 0.98) and the veil with
`animate-overlay-in`. Under `prefers-reduced-motion` all of it stops.
Loops (spinner, thinking dots, the working-text sweep) keep their own
timing.

## Primitives

- **Button**: `primary` (accent fill), `secondary` (quiet filled surface,
  Cancel), `ghost` (text, hover fill), `destructive` (danger fill). Sizes
  `xs` 24, `sm` 28, `md` 32 (default). Filled variants use `v2-raised`: an
  edge 13% darker than the fill, an inset bevel, hover deepens the fill 7%,
  press 14%. Disabled is 50% opacity.
- **IconButton**: ghost, hover fill; `pressed` takes the selected fill.
- **Menu / MenuItemView**: one opaque surface, faint edge, 4px padding,
  rows with a 6px corner and a 1px gap; labels muted at rest, ink when
  pointed at, focused or selected.
- **Popover, HoverCard**: the same surface (`PopoverSurface`).
- **Tooltip**: a short phrase, 12/16, radius 6, 4 × 8 padding, no arrow.
- **Modal**: flat veil, then the dialog frame (`ModalSurface`) with a
  16px title; opens from 0.98. One way out: when the content has a button
  named Cancel the corner close is not drawn; a step or dialog without one
  keeps it (after the content in tab order). `showCloseButton` forces either
  way. Escape always closes a dismissible dialog.
- **TextField, Textarea, SearchField**: field fill with the 3:1 stroke,
  32px, control radius, focus outline.
- **Toggle**: inset track, accent when on, the knob slides.
- **SegmentedControl**: field track (radius 10, 3px padding), selected
  segment on `surface-3` with the soft bevel, radius 7.
- **DropdownTrigger**: `field` is the secondary button's surface; `ghost`
  shows hover with the surface.
- **Chip, Pill, CountBadge, StatusDot**: token fills, tabular figures in
  counts.
- **Card**: surface, hairline, radius 10; interactive cards show hover with
  the next surface and a stronger edge.
- **SectionHeader, SettingsRow**: sentence-case 14px medium (panel) or 16px
  semibold (settings) titles; rows divided by one hairline.

[upstream]: https://github.com/OrchestratorInc/agent-orchestrator/tree/0f10e47ad2fc0d7409067db71905db7bf93284d1
[license]: https://github.com/OrchestratorInc/agent-orchestrator/blob/0f10e47ad2fc0d7409067db71905db7bf93284d1/LICENSE
[design]: https://github.com/OrchestratorInc/agent-orchestrator/blob/0f10e47ad2fc0d7409067db71905db7bf93284d1/DESIGN.md
[tokens]: https://github.com/OrchestratorInc/agent-orchestrator/blob/0f10e47ad2fc0d7409067db71905db7bf93284d1/frontend/src/styles/tokens.css
[styles]: https://github.com/OrchestratorInc/agent-orchestrator/blob/0f10e47ad2fc0d7409067db71905db7bf93284d1/frontend/src/renderer/styles.css
