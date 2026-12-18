# Web design language

Art direction adapted from [OrchestratorInc/agent-orchestrator][upstream] by OrchestratorInc and its contributors, licensed under [Apache License 2.0][license]. The source links are pinned to the revision surveyed. The web palette, hierarchy, and component rules below adapt those references to our own shell and identity.

Use this document as the target for the web token and primitive migration. [SPEC.md](SPEC.md) documents the current artboards and markup. Land the migration through [the shared web theme][theme] and primitives so the shell, pages, and portal overlays can switch together.

## Colour and surfaces

Use warm, near-neutral planes with opaque sidebar, canvas, cards, and overlays. Reserve accent for focus, links, and decisions that need attention. Apply the theme preference at the document root so portals, native form controls, and scrollbars follow it. Offer System, Light, and Dark. System follows the OS, including changes while the page is open.

Each row maps a current dark token to its target CSS custom property. A dash in the current column means a new role. In the value columns, `ok(…)` denotes CSS `oklch(…)`, and `ink N%` means `color-mix(in oklch, var(--color-text-primary) N%, transparent)`.

| Current `--color-*` suffix and value | Target `--color-*` suffix | Dark | Light |
| --- | --- | --- | --- |
| `ground` `#0f1012` | `bg-shell` | `ok(0.192 0.002 75)` | `ok(0.968 0.002 80)` |
| `panel` `#16171a` | `bg-canvas` | `ok(0.222 0.002 75)` | `ok(0.985 0.002 85)` |
| `surface` `#1e1f23` | `bg-card` | `ok(0.260 0.002 75)` | `#ffffff` |
| `surface-2` `#26272c` | `bg-secondary` | `ok(0.303 0.002 75)` | `ok(0.955 0.002 80)` |
| `surface-3` `#2e3036`, `selected` white 7% | `bg-active` | ink 11% | ink 11% |
| `hover` white 6% | `bg-hover` | ink 7% | ink 7% |
| `field` white 5% | `bg-field` | `ok(1 0 0 / 4%)` | `ok(0 0 0 / 4%)` |
| `badge` white 8% | `bg-badge` | `var(--color-bg-secondary)` | `var(--color-bg-secondary)` |
| `control-off` `#3a3c43` | `bg-control-off` | `ok(0.360 0.002 75)` | `ok(0.915 0.002 80)` |
| `popover` `rgba(36,37,42,.8)`, `modal` `rgba(30,31,35,.92)` | `bg-overlay` | `ok(0.308 0.002 75)` | `#ffffff` |
| `veil` `rgba(8,9,11,.45)` | `bg-scrim` | `ok(0 0 0 / 24%)` | `ok(0 0 0 / 14%)` |
| `line` white 7% | `border-hairline` | `ok(1 0 0 / 7%)` | `ok(0 0 0 / 8%)` |
| `line-strong` white 12% | `border-strong` | `ok(1 0 0 / 12%)` | `ok(0 0 0 / 12%)` |
| `line-raised` white 9% | `border-overlay` | ink 5% | ink 5% |
| `input-stroke` `#72757d` | `border-control` | `#82807e` | `#85817d` |
| `ink` `#ececef` | `text-primary` | `ok(0.970 0.002 85)` | `ok(0.180 0.002 70)` |
| `ink-2` `#b9bcc4` | `text-muted` | `ok(0.730 0.003 80)` | `ok(0.480 0.003 70)` |
| `ink-3` `#8d919a`, `ink-4` `#6c7079` | `text-passive` | `ok(0.650 0.003 80)` | `ok(0.520 0.003 70)` |
| `code-ink` `#8fb8ff`, `link` `#a9c4ff` | `text-code`, `text-link` | `#88b8e5` | `#2f6da4` |
| `link-hover` `#d6e3ff` | `text-link-hover` | `#a9cdee` | `#295984` |
| `code-bg` `rgba(110,160,255,.1)` | `bg-code` | `rgb(51 138 211 / 10%)` | `rgb(51 138 211 / 8%)` |
| `focus` `#7aa7ff` | `focus-ring` | `#88b8e5` | `#2f6da4` |
| Light fill borrowed from `ink` `#ececef` | `action-primary` | `ok(0.905 0.002 85)` | `ok(0.240 0.002 70)` |
| `on-light` `#111214` | `action-primary-text` | `ok(0.222 0.002 75)` | `ok(0.970 0.002 85)` |
| — | `action-accent`, `action-accent-text` | `#88b8e5`, `#151514` | `#2f6da4`, `#ffffff` |

Status colours use named states. Use the same colour for the marker and status text, accompanied by a word or distinct glyph. The web adaptation deepens the light review and success hues for legible labels and separates human attention from review. These roles map presentation without changing the existing board transitions.

| Current `--color-*` suffix and value | Target `--color-*` suffix | Dark | Light |
| --- | --- | --- | --- |
| `blue` `#6aa5ff` | `status-working` | `#60a5fa` | `#1d4ed8` |
| `pink` `#f07ab8` | `status-validating` | `#e58bb5` | `#9b4871` |
| `orange` `#f2a43a` | `status-review` | `#f59e0b` | `#945300` |
| `orange` `#f2a43a` for input requests | `status-needs-input` | `#ff896f` | `#a33122` |
| `green` `#45d08f` | `status-success` | `#4ade80` | `#166534` |
| `red` `#f26d6d` | `status-error` | `#ff7966` | `#9d0006` |
| `red` `#f26d6d` for danger actions | `action-danger`, `action-danger-text` | `#fb4934`, `#151514` | `#9d0006`, `#ffffff` |
| `ink-3` `#8d919a` for idle | `status-idle` | `var(--color-text-passive)` | `var(--color-text-passive)` |
| `violet` `#a58bff` for identity | `identity-coordinator` | `#c084fc` | `#7e22ce` |
| `agent-orchestrator` violet 16% | `identity-coordinator-bg` | identity colour at 16% | identity colour at 12% |

Mix identity tints in OKLCH with transparent. The two fixed agent monograms continue to use identity-only pairs under `--color-agent-claude` / `--color-agent-claude-ink` (`#e2773f` / `#1a0f08`) and `--color-agent-codex` / `--color-agent-codex-ink` (`#6f7cf6` / `#0b0d24`) in both modes. Resolve former `on-light` uses on switches and badges against their actual fill, using `action-primary-text` on a primary fill and `text-primary` on the neutral badge fill.

Use primary, muted, or passive text at full strength. Reserve opacity for disabled, pending, and drag states. Check 4.5:1 for readable text, including metadata, on its actual surface. Use a 2px focus outline with 2px offset and a boundary at least 3:1 against adjacent colours where required to identify a control. A hairline is a 1px separator for lanes, grouped list rows, and overlays. Strong edges mark interactive boundaries when the ordinary hairline is insufficient. Use one divider between peers.

Replace `--background-image-ambient` with `none` and paint the shell with `bg-shell`. Replace permanent `shadow-panel`, `shadow-composer`, and `shadow-raised` with `none`. Use these transient shadows and primary inset in both themes unless specified.

| Current | Target | Dark | Light |
| --- | --- | --- | --- |
| `--shadow-popover` `0 18px 50px rgba(0,0,0,.55)` | `--shadow-popover` | `0 4px 12px -4px rgb(0 0 0 / 24%)` | `0 4px 12px -4px rgb(0 0 0 / 14%)` |
| `--shadow-modal` `0 30px 80px rgba(0,0,0,.6)` | `--shadow-dialog` | `0 24px 56px -16px rgb(0 0 0 / 32%), 0 6px 16px -6px rgb(0 0 0 / 18%)` | `0 24px 56px -16px rgb(0 0 0 / 18%), 0 6px 16px -6px rgb(0 0 0 / 10%)` |
| `--shadow-primary` `inset 0 1px 0 #fff, 0 1px 2px rgba(0,0,0,.4)` | `--shadow-control-inset` | `inset 0 1px 0 rgb(255 255 255 / 12%), inset 0 -1px 0 rgb(0 0 0 / 8%), 0 1px 3px rgb(0 0 0 / 1%)` | Same as dark |

Use solid overlays as the web default. A command palette may use `bg-overlay` at 90% in OKLCH with a named 16px backdrop blur when foreground contrast holds. Fall back to the solid colour under reduced transparency and when backdrop filters are unavailable. Use the scrim alone behind dialogs. References: [upstream tokens][tokens], [renderer overrides][styles], [design guide][design].

## Type, icons, and shape

Use self-hosted Geist Variable for UI and Geist Mono Variable for code, with system and monospace fallbacks across platforms. Map `--font-ui` from Inter to Geist Variable and `--font-code` from JetBrains Mono to Geist Mono Variable. Use weight 400 for text, 500 for controls and selected rows, and 600 for headings. Use tabular figures for times, usage, and aligned counts. Apply mono to paths, branch names, diffs, and commands.

| Current `--text-*`, size/line height | Target `--text-*`, size/line height | Role |
| --- | --- | --- |
| — | `caption` 11/16px | Compact counts, shortcuts |
| `meta` 12/16px | `label` 12/16px | Metadata, helper copy |
| `secondary` 13/18px | `control` 13/18px | Buttons, rows, tabs, menus |
| `ui` 14/20px | `body` 14/20px | UI prose. Use control for interactive chrome |
| `chat` 15/24px | `chat` 14/22px | Long chat turns |
| `section` 16/22px | `subtitle` 16/22px | Section and dialog titles |
| `title` 18/24px | `heading-sm` 18/24px | Empty-state and first-run headings |
| — | `heading` 22/28px | Page titles |
| `display` 30/36px | `display` 24/32px | A greeting or headline figure |
| `mono` 13/20px, `code` 12.5/20px | `code` 13/20px | Code and terminal text |

Keep one typed `Icon` primitive backed by the existing Lucide-style set. Use our own paths and wordmark with the upstream editorial set as a reference for optical weight. Use rounded caps and joins, `currentColor`, and a 1.75 stroke on the 24-unit viewBox. Expose `--size-icon-xs` 12px for metadata and chevrons, `sm` 14px for rows and menus, `md` 16px for toolbars, and `lg` 18px for headings and prominent actions. Use `--size-icon-glyph` 10px inside badges and `--size-icon-display` 24px for a single empty-state mark. Keep icon size independent of hit area. Icon-only controls have accessible names. References: [upstream icon spec][icons], [shared UI icon boundary][product-icons].

| Current radius | Target radius |
| --- | --- |
| `panel` 14px | `panel` 12px (20px frame radius minus 8px inset) |
| `modal` 16px | `dialog` 14px |
| `card` 12px | `card` 10px |
| `popover` 12px | `overlay` 15px (10px row + 4px padding + 1px edge) |
| `composer` 18px | `composer` 20px (10px control + 10px inset) |
| `control` and `nav` 8px | `control` 10px, `control-nested` 8px for dialog footer controls |
| `chip` 6px | `chip` 6px |
| `pill` 999px | `pill` 999px |

Derive concentric corners from inner radius plus inset where both edges are visible. Use 4px for tiny marks. Keep the 4px spacing grid, with 6px, 10px, and 14px steps for dense groups. Use 12–16px within a group and 24–32px between distinct regions. References: [upstream type and shape rules][design], [renderer radii][styles].

## Motion

Replace ad hoc transition durations with `--duration-quick` 80ms (exit and scrim), `--duration-fast` 120ms (hover and colour), `--duration-normal` 150ms (menu and small state change), `--duration-moderate` 200ms (disclosure), `--duration-slow` 250ms (larger entry), and `--duration-panel` 280ms (shell layout). Use `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)` for entry and exit, `--ease-in-out: cubic-bezier(0.77, 0, 0.175, 1)` for on-screen movement, and `--ease-drawer: cubic-bezier(0.32, 0.72, 0, 1)` for a drawer. Open keyboard search instantly. Hover and press change fill and never move the control. Keep looping status motion to transform or opacity and show a static status under reduced motion. Replace layout-driven sweeps with a composited mask or a static indicator. Mirror tokens in JS only when an API cannot consume CSS variables, with a synchronization check. References: [upstream motion rules][design], [duration tokens][tokens].

## Components

- **Shell and sidebar.** Keep our 248px sidebar, 52px top bar, 400px inspector, and 760px chat measure. Give the canvas its own 8px inset and use a 4px gap between session and inspector. Group projects as contiguous 32px rows with 14px icons and 13px labels. Indent child sessions, highlight selection with the active surface, and reserve room for trailing controls so hover and focus leave labels in place. Provide 44px touch targets and a dismissible drawer on narrow screens. Keep project identity, notifications, and account actions in their existing shell locations. [Upstream sidebar][sidebar]
- **Buttons.** Keep one primary action per region. Use a neutral primary, quiet filled secondary, and ghost tertiary. Accent marks a decision that needs attention. Danger uses the danger pair and confirmation for hard-to-reverse actions. Expose 24px compact, 28px small, and 32px default heights, with a 44px touch target on touch layouts. Press changes fill and filled controls use the shared inset. Disable repeat submission immediately, show a pending label and spinner after 200ms, and reserve enough width for the change. Use `Button` for actions and a shared pressable primitive for interactive rows, cards, tabs, and disclosures. [Upstream button rules][design]
- **Menus and fields.** Use one elevated surface with 4px padding, a 1px overlay edge, 32px rows, and a single divider between meaningful groups. Reuse shared menus for settings and task selectors. Keep labels above fields, show selected values in triggers, and place actionable errors next to the field. Reserve space or fetch content before showing an overlay whose rows would otherwise shift. Keep keyboard navigation, selection state, viewport collision handling, and focus return in the primitive. [Upstream menu primitive][menu]
- **Dialogs.** Our shared `Modal` owns the frame, scrim, title, focus trap, and focus return. Callers set width and layout. Default confirmations to 400px (up to 700px when there is reading material), clamped to the viewport. Use 12px inset at the close control and footer, a 14px frame, and one visible exit. A footer Cancel uses secondary styling and replaces the corner close button. Keep Escape, with dismissal behavior defined by the modal. Settings use a compact navigation rail and grouped rows divided by hairlines. [Upstream dialog rules][design]
- **Tooltips.** Use one short phrase or shortcut, 12/16px type, 6px corners, 4px vertical and 8px horizontal padding, and the elevated fill. Open after 500ms on hover or immediately on keyboard focus. A tooltip supplements an accessible name and leaves the trigger operable. [Upstream tooltip primitive][tooltip]
- **Board and cards.** Use one grid with shared lane dividers. Each lane header shows a semantic mark, sentence-case heading, and count. A card has one 1px edge, 10px radius, 12px padding, and no lift. Order the content as agent and title, distinguishing branch, PR/review evidence, derived status, then time or usage. Reserve a trailing slot for actions. Archive sits outside the lanes. Keep our board workflow and expose a keyboard equivalent wherever drag changes state. [Upstream shared board view][board]
- **Empty states.** Use one centered 24px line icon where it helps orientation, an 18/24px semibold heading, a 14/20px muted next step, and one relevant action. Filters, initial emptiness, and errors each get copy specific to the state. Keep any illustration original to our product and reserve it for a first-use page or panel. [Upstream empty-state layout][empty]
- **Copy.** Use sentence case for pages, actions, headings, statuses, and labels. Keep standard acronyms and identifiers as written. Use the words people act on, such as “Agents”, “Accounts”, and “Archived sessions”. Explain missing prerequisites and failures where they occur. Give a clear action such as “Search sessions”, with no trailing ellipsis or repeated label. [Upstream copy rules][design]

## Design lint to adopt

Apply checks to web TSX and CSS, with shared primitives and theme definitions as the sanctioned places for recipes and raw token declarations. Emit file, line, and the applicable token or primitive. Add representative pass/fail fixtures with the migration.

1. Require named semantic colours in UI classes, CSS, and constants. Reject raw palette utilities, raw colours, text opacity modifiers, and opacity used as an extra text strength. Keep documented exceptions for identity palettes, provider marks, terminal syntax, and isolated illustrations.
2. Enforce named type, icon, radius and motion scales. Reject arbitrary and retired sizes, numeric dimensions on icon components or descendant SVG selectors, inline radius and transition literals, and off-scale spacing. Keep opt-outs narrow for data-driven dimensions such as a progress value.
3. Require shared buttons, pressable rows, icons, and overlays. Ban direct icon-library imports, primitive recipe imports, raw buttons outside the primitive layer, direct third-party dialog imports, and overrides of a primitive's visual recipe. Check that confirmations use the shared layout and that Cancel and a corner close do not appear together.
4. Reject gradients in product chrome, decorative hover and press transforms, `uppercase` UI utilities, and cursor overrides on ordinary or disabled controls. Keyboard focus, genuine links and functional cursors have shared rules. Require `:has()` selectors to be scoped to a specific component or element.
5. Check that literal utility classes generate CSS. Set a per-file baseline for existing violations that must be migrated incrementally, then only allow counts to fall. Require an explanation on rule suppressions and avoid expanding baseline entries for new work.

Use lint for source patterns and the UI gallery for rendered behavior. Verify both themes, long names, narrow layouts, focus and touch targets, nested menus, Cancel, and disabled, loading, empty, and error states. References: [upstream guard test][guard], [lint plugin][lint], [design guide][design].

[theme]: ../../../apps/web/src/ui/theme.css
[upstream]: https://github.com/OrchestratorInc/agent-orchestrator/tree/38841745151027fc70e5e9d0ffb107be0fb4326c
[license]: https://github.com/OrchestratorInc/agent-orchestrator/blob/38841745151027fc70e5e9d0ffb107be0fb4326c/LICENSE
[tokens]: https://github.com/OrchestratorInc/agent-orchestrator/blob/38841745151027fc70e5e9d0ffb107be0fb4326c/frontend/src/styles/tokens.css
[styles]: https://github.com/OrchestratorInc/agent-orchestrator/blob/38841745151027fc70e5e9d0ffb107be0fb4326c/frontend/src/renderer/styles.css
[design]: https://github.com/OrchestratorInc/agent-orchestrator/blob/38841745151027fc70e5e9d0ffb107be0fb4326c/DESIGN.md
[icons]: https://github.com/OrchestratorInc/agent-orchestrator/blob/38841745151027fc70e5e9d0ffb107be0fb4326c/ICONS.md
[product-icons]: https://github.com/OrchestratorInc/agent-orchestrator/blob/38841745151027fc70e5e9d0ffb107be0fb4326c/packages/product-ui/src/icons.tsx
[sidebar]: https://github.com/OrchestratorInc/agent-orchestrator/blob/38841745151027fc70e5e9d0ffb107be0fb4326c/frontend/src/renderer/components/Sidebar.tsx
[menu]: https://github.com/OrchestratorInc/agent-orchestrator/blob/38841745151027fc70e5e9d0ffb107be0fb4326c/frontend/src/renderer/components/ui/dropdown-menu.tsx
[tooltip]: https://github.com/OrchestratorInc/agent-orchestrator/blob/38841745151027fc70e5e9d0ffb107be0fb4326c/frontend/src/renderer/components/ui/tooltip.tsx
[empty]: https://github.com/OrchestratorInc/agent-orchestrator/blob/38841745151027fc70e5e9d0ffb107be0fb4326c/frontend/src/renderer/components/EmptyState.tsx
[board]: https://github.com/OrchestratorInc/agent-orchestrator/blob/38841745151027fc70e5e9d0ffb107be0fb4326c/packages/product-ui/src/SessionsBoardView.tsx
[guard]: https://github.com/OrchestratorInc/agent-orchestrator/blob/38841745151027fc70e5e9d0ffb107be0fb4326c/frontend/src/renderer/design-system-guard.test.ts
[lint]: https://github.com/OrchestratorInc/agent-orchestrator/tree/38841745151027fc70e5e9d0ffb107be0fb4326c/frontend/oxlint-plugin-ao
