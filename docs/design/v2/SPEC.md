# V2 design spec: shared tokens and canonical markup

This is the contract every V2 artboard follows. Copy the snippets; do not invent
new colours, radii or font sizes. If something you need is missing, derive it
from these tokens and say so in your report.

## What we are designing

A self-hosted orchestrator for AI coding agents (a PWA, desktop-first, also on
phones). Product name: **Orchestrator** (display name; our own wordmark and
glyph below). Each project has two views:

- **Board**: kanban of sessions by stage (Building, Validating, In review, Ready).
- **Orchestrator**: a chat with an orchestrator agent that spawns worker
  sessions (each on its own branch) and talks to them.

Worker sessions are chats with a switchable right side panel: Info (PR,
session controls, activity, usage), Files (workspace tree), Browser (live
view of what the agent opened), Review (review controls + summary).

The reference screenshots stayed with the user (they show private account data);
the boards in `boards/` (canvas source) and `preview/` (plain HTML: open
`preview/V2Board.html` etc. in a browser at 1440 px wide) capture what they
showed. The settings dialog has one preview per tab
(`preview/V2Settings-General.html` …). Match their structure, density and
behaviour closely. Do NOT use another product's logo or the agents' real
brand marks: use our glyph for the app and the providers' own marks, in their colours, for agents. Never show a real email address: the account is
`you@example.com`.

Sample content: the user's CTF project `cctf-2`. Chrome (labels, buttons) is
English; agent and orchestrator messages are French, like the references.
Paths: `~/code/cctf-2`, never a real home folder. Session prefix `ao`.
Worker titles (reuse these, same branches):

| Title | Branch | PR | State |
|---|---|---|---|
| OSINT easy : footing de l'elfe en GPX (elf-run) | elf-run | — | Working, Building |
| OSINT multi : traînées d'étoiles, durée et latitude (star-trails) | star-trails | #96 | Awaiting review, In review |
| Forensics medium : reflet dans la boule de Noël (christmas-bauble) | christmas-bauble | #94 | Approved, Ready |
| Stego multi : recadrage raté, EXIF et aCropalypse (cropped-out) | cropped-stego | — | Working, Building |
| OSINT multi : radar et plaque floutée (speed-trap) | speed-trap | #95 | Checks running, In review |
| IoT multi : broker MQTT des rennes (reindeer-tracker) | iot-mqtt-chal | #90 | Fixing CI failures, Validating |
| IoT hard : analyse de consommation AES (santa-badge) | santa-badge-cpa | — | Working, Building |
| IoT easy : port de debug UART (toy-debug-port) | uart-capture | — | Needs your input, Building |
| IoT multi : bus CAN du traîneau (sleigh-bus) | challenge-ideas | #87 | Awaiting review, In review |
| Liste des challenges | — | — | Idle (orchestrator-free chat) |

## Canvas file rules (from the Design type; these fail silently)

- Each artboard is ONE file `/private/tmp/claude-501/s/382983934373/scratchpad/design/project/V2<Name>.dc.html`.
  Flat in `project/`, stem starts with `V2`. Never touch other files.
- Skeleton, exactly (keep the `support.js` line byte for byte):

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Board with sessions by stage</title>
<script src="./support.js"></script>
</head>
<body>
<x-dc>
<helmet>
  …BASE HELMET (below), verbatim…
</helmet>
<div …root…>
</div>
</x-dc>
<script type="text/x-dc" data-dc-script data-props='{"$preview":{"width":1440,"height":940}}'>
class Component extends DCLogic {
  renderVals() {
    return {};
  }
}
</script>
</body>
</html>
```

- Close every non-void element; quote every attribute. All UI is markup inside
  `<x-dc>`; never build DOM from script (`innerHTML`, `appendChild`).
- `{{ hole }}` is a dotted lookup into `renderVals()` only, never an
  expression. `<sc-for list="{{ items }}" as="it" hint-placeholder-count="3">`
  and `<sc-if value="{{ flag }}" hint-placeholder-val="{{ true }}">` exist;
  events: `onClick="{{ fn }}"` with `fn` from `renderVals()`. Static markup is
  preferred for comps; only the boards your brief marks interactive need state.
- `data-props` is single-quoted JSON; `&amp;` for `&`, `&#39;` for `'`.
- Styling: inline `style="…"` on elements for everything visual. The helmet
  `<style>` holds only the base block below (page basics, link colours,
  keyframes, the few helper classes). Do not add more helmet rules unless a
  state truly can't be inline (hover, focus, animation): then add a short,
  clearly named class at the END of the helmet style.
- Lay out sibling groups with flex/grid + `gap`, never whitespace or margins
  between siblings. Grids: `grid-template-columns: repeat(N, minmax(0, 1fr))`.
- Real controls: `<button type="button">`, `<a href>`, `<input>` with a
  `<label>` (visually hidden label is fine: use `aria-label` on the input).
  Icon-only buttons get `aria-label`. Decorative SVG gets `aria-hidden="true"`.
- No emoji, no images, no iframes, no fake OS status bars, no traffic lights.
- Desktop SCREENS are pages: root is fluid (no px width), `min-height: 940px`
  (or the height in your brief), and the canvas entry will get
  `"expand":"fill"`. COMPONENT SHEETS and MOBILE boards are fixed size: root has
  explicit `width` and `min-height` = the frame size in your brief.

## Base helmet (copy verbatim into every artboard)

```html
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&amp;family=JetBrains+Mono:wght@400;500&amp;display=swap" rel="stylesheet">
<style>
body{margin:0;background:#0f1012}
a{color:#a9c4ff;text-decoration:none}a:hover{color:#d6e3ff}
button,input,textarea,select{font:inherit;color:inherit}
button{cursor:pointer}
:focus-visible{outline:2px solid #7aa7ff;outline-offset:2px}
.mono{font-family:'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,monospace}
.num{font-variant-numeric:tabular-nums}
.hov{transition:background-color .15s,color .15s}
.hov:hover{background-color:rgba(255,255,255,.06)!important;color:#ececef!important}
.frost{-webkit-backdrop-filter:blur(28px) saturate(160%);backdrop-filter:blur(28px) saturate(160%)}
.veil{-webkit-backdrop-filter:blur(14px) saturate(120%);backdrop-filter:blur(14px) saturate(120%)}
.clip{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@keyframes spin{to{transform:rotate(360deg)}}
.spin{animation:spin 1.2s linear infinite;transform-origin:50% 50%}
@keyframes shimmer{from{background-position:120% 0}to{background-position:-20% 0}}
.shimmer{background-image:linear-gradient(90deg,#a7abb4 0%,#a7abb4 42%,#eaf1ff 50%,#a7abb4 58%,#a7abb4 100%);background-size:300% 100%;-webkit-background-clip:text;background-clip:text;color:transparent!important;animation:shimmer 2.6s linear infinite}
@keyframes blink{0%,100%{opacity:.25}50%{opacity:1}}
.think i{animation:blink 1.4s ease-in-out infinite}
.think i:nth-child(3n+2){animation-delay:.2s}.think i:nth-child(3n){animation-delay:.4s}
@media (prefers-reduced-motion:reduce){.spin,.shimmer,.think i{animation:none!important}.shimmer{color:#c4c8d0!important;background:none}.hov{transition:none}}
</style>
```

## Tokens

The art direction, its rules and the old to new token table are in
[DESIGN-LANGUAGE.md](DESIGN-LANGUAGE.md). The values below are the dark theme
(the default); `apps/web/src/ui/theme.css` holds both themes.

Dialogs show one way out: a footer Cancel (secondary button) or, in a dialog
without one, the corner close button, never both; Escape always closes.

Fonts: `font-family: Geist, system-ui, -apple-system, 'Segoe UI', sans-serif`
on every root. Mono (Geist Mono) via `class="mono"`. Tabular figures via
`class="num"`.

| Token | Value | Use |
|---|---|---|
| ground | `#151413` | window ground (sidebar and top bar sit on it), flat: no gradient |
| panel | `#1c1b1a` | the inset content panel |
| panel border | `1px solid rgba(255,255,255,.07)` | no panel shadow |
| surface | `#252423` | cards, composer, code blocks |
| surface-2 | `#2f2e2d` | secondary button fill, chips |
| surface-3 | `#3b3a39` | the selected segment |
| hover / selected | `rgba(246,245,244,.07)` / `.11` | hover fill, pressed or selected row |
| field | `rgba(255,255,255,.04)` | input fill (with the `#888785` input stroke, 3:1 on any surface) |
| line | `rgba(255,255,255,.07)` | hairlines, dividers |
| line-strong | `rgba(255,255,255,.12)` | card borders on hover |
| ink | `#f6f5f4` | primary text (foreground) |
| ink-2 | `#a9a7a6` | secondary text (muted) |
| ink-3 | `#9c9b99` | passive: counts, times, labels (4.5:1 on every surface, dialogs included) |
| ink-4 | `#646361` | disabled and decoration only, never needed text |
| accent | `#e0dfde` with `on-light` `#1c1b1a` | the primary button, on switches, count badges |
| code ink | `#66a4de` on `rgba(51,138,211,.16)` | inline code chips |
| popover | `#30302f`, border `1px solid rgba(255,255,255,.05)`, radius 10, padding 4, shadow `0 4px 12px -4px rgba(0,0,0,.14), 0 12px 32px -12px rgba(0,0,0,.32)` | menus, pickers, hover cards, tooltips (radius 6) |
| modal veil | `rgba(0,0,0,.24)`, no blur | behind dialogs |
| modal | `#30302f`, border `1px solid rgba(255,255,255,.05)`, radius 14, shadow `0 24px 56px -16px rgba(0,0,0,.32), 0 6px 16px -6px rgba(0,0,0,.18)` | dialogs |

Status colours (dot, label text and spinner use the same hue):

| Stage / state | Colour |
|---|---|
| Building, Working | blue `#60a5fa` |
| Validating, Fixing CI failures | pink `#e58bb5` |
| In review, Awaiting review, Needs your input | orange `#f59e0b` |
| Ready, Approved, Checks passing | green `#4ade80` |
| Failed, Not mergeable, deletions | red `#ff6f5c` (danger button fill `#cc241d`) |
| Idle | ink-3 `#9c9b99` (hollow circle) |
| Orchestrator (its own identity) | violet `#c084fc` |
| additions | green `#4ade80` |

Radii: xs 4 · sm 6 · md 8 · lg 10; panel 12 · modal 14 · card 10 ·
popover 10 (menu rows 6) · composer 18 · control/button/input 8 · nav item 8 ·
chip 6 · pill/badge 999.

Type scale (Geist): 11/14 caption · 12/16 label and meta · 13/18 control and
secondary · 14/20 body and UI base · 14/22 chat text · 16/22 subtitle and
section titles (600) · 18/24 heading-sm, card and empty-state titles (600) ·
22/28 page heading (600) · 24/32 the new-task greeting (500). Mono 13/20, in
code blocks 12/20. No half sizes; no ALL CAPS.

Icons: 12, 14, 16 or 18px in chrome (10 inside a badge, 24 heading an empty
state), stroke 1.5.

Motion: quick 80ms, fast 120ms (hover), normal 150ms (menus), moderate
200ms, slow 250ms, panel 280ms; ease-out `cubic-bezier(.23,1,.32,1)`.
Controls never move on hover or press.

Spacing: 4-pt grid. Sidebar 248px. Top bar 52px. Side panel 400px (browser
view 52% of the content width). Chat column max 760px, centred.

## Icons

Inline stroke SVG, `width="16" height="16" viewBox="0 0 24 24" fill="none"
stroke="currentColor" stroke-width="1.75" stroke-linecap="round"
stroke-linejoin="round" aria-hidden="true"`. Use these paths (Lucide shapes):

- plus `<path d="M12 5v14M5 12h14"></path>`
- search `<circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.5-3.5"></path>`
- bell `<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"></path><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"></path>`
- sidebar `<rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M9 4v16"></path>`
- panel-right `<rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M15 4v16"></path>`
- orchestrator (tree) `<circle cx="12" cy="5" r="2"></circle><circle cx="5" cy="19" r="2"></circle><circle cx="12" cy="19" r="2"></circle><circle cx="19" cy="19" r="2"></circle><path d="M12 7v10M5 17v-3h14v3"></path>`
- board `<rect x="3" y="4" width="5" height="16" rx="1.5"></rect><rect x="10" y="4" width="5" height="11" rx="1.5"></rect><rect x="17" y="4" width="4" height="14" rx="1.5"></rect>`
- play `<path d="M7 4v16l13-8z"></path>`
- list `<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"></path>`
- folder `<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>`
- globe `<circle cx="12" cy="12" r="9"></circle><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"></path>`
- review (check-circle) `<circle cx="12" cy="12" r="9"></circle><path d="m8.5 12 2.5 2.5 4.5-5"></path>`
- branch `<circle cx="6" cy="5" r="2"></circle><circle cx="6" cy="19" r="2"></circle><circle cx="18" cy="7" r="2"></circle><path d="M6 7v10M18 9c0 4-6 3-12 8"></path>`
- pull request `<circle cx="6" cy="5" r="2"></circle><circle cx="6" cy="19" r="2"></circle><circle cx="18" cy="19" r="2"></circle><path d="M6 7v10M18 17V9a3 3 0 0 0-3-3h-4M13 3l-2 3 2 3"></path>`
- pull-request-draft `<circle cx="18" cy="18" r="3"></circle><circle cx="6" cy="6" r="3"></circle><path d="M18 6V5M18 11v-1M6 9v12"></path>`
- pull-request-closed `<circle cx="6" cy="6" r="3"></circle><circle cx="18" cy="18" r="3"></circle><path d="M6 9v12M21 3l-6 6M21 9l-6-6M18 11.5V15"></path>`
- merge `<circle cx="18" cy="18" r="3"></circle><circle cx="6" cy="6" r="3"></circle><path d="M6 21V9a9 9 0 0 0 9 9"></path>`
- issue-open `<circle cx="12" cy="12" r="10"></circle><circle cx="12" cy="12" r="1"></circle>` · issue-closed `<circle cx="12" cy="12" r="10"></circle><path d="m9 12 2 2 4-4"></path>` · issue-skipped `<circle cx="12" cy="12" r="10"></circle><path d="M9 15l6-6"></path>`
- Pull requests, merge requests and issues show their state by shape and status colour, never colour alone (`ui/document-state.ts`): pull request open (green, pull request), draft (ink-3, pull-request-draft), merged (violet, merge), closed (red, pull-request-closed); issue open (green, issue-open), completed (violet, issue-closed), not planned (ink-3, issue-skipped). An unknown state keeps the neutral icon in ink-3. The accessible name starts with the state ("Merged pull request #13 …").
- chevron-down `<path d="m6 9 6 6 6-6"></path>` · chevron-right `<path d="m9 6 6 6-6 6"></path>` · chevron-up `<path d="m6 15 6-6 6 6"></path>`
- x `<path d="M6 6l12 12M18 6 6 18"></path>`
- pin `<path d="M12 17v5M9 3h6l-1 6 4 4H6l4-4z"></path>`
- archive `<rect x="3" y="4" width="18" height="5" rx="1"></rect><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"></path>`
- copy `<rect x="8" y="8" width="13" height="13" rx="2"></rect><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"></path>`
- undo `<path d="M9 14 4 9l5-5"></path><path d="M4 9h11a5 5 0 0 1 0 10h-3"></path>`
- fork `<circle cx="6" cy="5" r="2"></circle><circle cx="18" cy="5" r="2"></circle><circle cx="12" cy="19" r="2"></circle><path d="M6 7v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7M12 12v5"></path>`
- terminal `<rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="m7 9 3 3-3 3M13 15h4"></path>`
- file `<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"></path><path d="M14 3v5h5"></path>`
- shield `<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"></path><path d="m9 12 2 2 4-4"></path>`
- arrow-up `<path d="M12 19V5M5 12l7-7 7 7"></path>` · arrow-down `<path d="M12 5v14M5 12l7 7 7-7"></path>`
- external `<path d="M7 17 17 7M8 7h9v9"></path>`
- info `<circle cx="12" cy="12" r="9"></circle><path d="M12 11v5M12 8h.01"></path>`
- gear `<circle cx="12" cy="12" r="3"></circle><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"></path>`
- automations `<rect x="3" y="5" width="18" height="16" rx="2"></rect><path d="M3 10h18M8 3v4M16 3v4M12 13v3l2 1"></path>`
- artifacts `<path d="M12 3 3 8l9 5 9-5z"></path><path d="M3 8v8l9 5 9-5V8M12 13v8"></path>`
- more-vertical `<path d="M12 5h.01M12 12h.01M12 19h.01"></path>` (stroke-width 3)
- check `<path d="m5 12 5 5 9-10"></path>` · double-check `<path d="m2 12 5 5 9-10M12 15l2 2 8-9"></path>`
- message `<path d="M4 5h16v11H9l-5 4z"></path><path d="M8 10h.01M12 10h.01M16 10h.01"></path>`
- trash `<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"></path>`
- key `<circle cx="8" cy="15" r="4"></circle><path d="m11 12 9-9M16 7l3 3"></path>`
- cue (play-outline) `<path d="M8 5v14l11-7z"></path>`
- wrench `<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.8-.7-.7-2.8z"></path>`
- monitor `<rect x="3" y="4" width="18" height="12" rx="2"></rect><path d="M8 20h8M12 16v4"></path>`
- refresh `<path d="M20 11a8 8 0 0 0-14.9-3M4 4v4h4M4 13a8 8 0 0 0 14.9 3M20 20v-4h-4"></path>`
- arrow-left `<path d="M19 12H5M11 6l-6 6 6 6"></path>` · arrow-right `<path d="M5 12h14M13 6l6 6-6 6"></path>`
- expand `<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"></path>`
- cursor-pick `<path d="m4 4 7 16 2-7 7-2z"></path>`
- sign-in `<path d="M10 17l5-5-5-5M15 12H3M15 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4"></path>`
- phone `<rect x="7" y="2" width="10" height="20" rx="2"></rect><path d="M11 18h2"></path>`
- commit `<circle cx="12" cy="12" r="3"></circle><path d="M3 12h6M15 12h6"></path>`
- plan `<path d="M10 6h10M10 12h10M10 18h10"></path><path d="m3 6 1.5 1.5L7 5M3 12l1.5 1.5L7 11M3 18l1.5 1.5L7 17"></path>`
- sparkle `<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"></path>`
- flask `<path d="M9 3h6M10 3v6L5 19a1 1 0 0 0 1 1.5h12a1 1 0 0 0 1-1.5L14 9V3"></path>`
- route `<circle cx="6" cy="18" r="2"></circle><circle cx="18" cy="6" r="2"></circle><path d="M8 18h7a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h7"></path>`
- scan `<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"></path><circle cx="12" cy="12" r="2"></circle>`
- code `<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"></path>`
- lightbulb `<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"></path><path d="M9 18h6M10 22h4"></path>`
- message-alert `<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path><path d="M12 7v2M12 13h.01"></path>`
- triangle-alert `<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"></path><path d="M12 9v4M12 17h.01"></path>`
- octagon-alert `<path d="M15.312 2a2 2 0 0 1 1.414.586l4.688 4.688A2 2 0 0 1 22 8.688v6.624a2 2 0 0 1-.586 1.414l-4.688 4.688a2 2 0 0 1-1.414.586H8.688a2 2 0 0 1-1.414-.586l-4.688-4.688A2 2 0 0 1 2 15.312V8.688a2 2 0 0 1 .586-1.414l4.688-4.688A2 2 0 0 1 8.688 2z"></path><path d="M12 8v4M12 16h.01"></path>`

## Brand marks

Our glyph (app logo), 20px, stroke `#ececef`:
`<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#ececef" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="3"></circle><path d="M12 3a9 9 0 0 1 9 9"></path><path d="M12 21a9 9 0 0 1-9-9"></path><path d="M5.6 5.6a9 9 0 0 1 4-2.3"></path></svg>`
followed by `Orchestrator` 15px 600.

Agent badges are the providers' own marks in their own colours, bare (no tile behind them), as separate images (`src/assets/agents/`, copied from agent-orchestrator); where a provider ships one mark per background, the active theme picks it. Only the fake agent keeps a monochrome glyph in the surrounding text color. Use 14px marks in lists and pills, 16px in card titles, and 18px in the model picker. Give standalone marks the agent’s accessible name.

## Canonical components (copy these)

### Status dot
`<span style="width: 8px; height: 8px; border-radius: 50%; background: #6aa5ff; flex: none"></span>`

### Working spinner (dotted ring), 14px, in the state colour
`<svg class="spin" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#6aa5ff" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"></path></svg>`

### Idle circle
`<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#8d919a" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="6"></circle></svg>`

### Thinking indicator (dot grid)
```html
<div style="display: flex; align-items: center; gap: 10px; color: #b9bcc4; font-size: 15px">
<span class="think" aria-hidden="true" style="display: grid; grid-template-columns: repeat(3, 4px); gap: 2px"><i style="width: 4px; height: 4px; border-radius: 1px; background: #b9bcc4"></i>…9 × i…</span>
<span>Thinking</span><span style="color: #8d919a">· 7m</span>
</div>
```

### Primary button (light, like "+ Task")
`<button type="button" style="display: inline-flex; align-items: center; gap: 6px; height: 34px; padding: 0 12px; border-radius: 8px; border: 1px solid rgba(0,0,0,.25); background: #ececef; color: #111214; font-size: 14px; font-weight: 600; box-shadow: inset 0 1px 0 #fff, 0 1px 2px rgba(0,0,0,.4)">+icon Task</button>`

### Ghost button / top-bar icon button
`<button type="button" class="hov" aria-label="Notifications" style="display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; border-radius: 8px; border: 0; background: transparent; color: #b9bcc4">…icon…</button>`
Active (selected panel switch): `background: #26272c; color: #ececef`.
Text ghost button (e.g. "Orchestrator" in the top bar): same, with `padding: 0 10px; gap: 8px; width: auto; font-size: 14px`.

### Segmented control (Setup | Cleanup)
Track `display: inline-flex; padding: 3px; gap: 2px; border-radius: 10px; background: #1e1f23; border: 1px solid rgba(255,255,255,.07)`; item `height: 30px; padding: 0 14px; border-radius: 7px; border: 0; font-size: 14px`; selected `background: #2e3036; color: #ececef; box-shadow: 0 1px 2px rgba(0,0,0,.4)`; other `background: transparent; color: #8d919a`.

### Toggle
`<button type="button" role="switch" aria-checked="true" aria-label="Automatically fix CI failures" style="width: 40px; height: 24px; border-radius: 999px; border: 0; padding: 2px; background: #ececef; display: inline-flex; justify-content: flex-end"><span style="width: 20px; height: 20px; border-radius: 50%; background: #111214"></span></button>`
Off: `background: #3a3c43; justify-content: flex-start`, knob `#ececef`.

### Dropdown trigger (settings rows, approval)
`<button type="button" class="hov" style="display: inline-flex; align-items: center; gap: 8px; height: 32px; padding: 0 10px; border-radius: 8px; border: 1px solid rgba(255,255,255,.09); background: #1e1f23; color: #ececef; font-size: 14px">…badge… Claude Code …chevron-down 14px ink-3…</button>`

### Settings row
Row: `display: flex; align-items: center; gap: 16px; min-height: 56px; padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,.07)`; label 14px ink; optional description under the label 13px/18px ink-3; control pushed right with `margin-left: auto`. Section heading above a group: 15px 600 ink, `padding-top: 20px`.

### Sidebar
Width 248px, transparent on the ambient ground, `padding: 10px 12px`, column, gap 18px.
- Header row: sidebar-toggle icon button, our glyph + "Orchestrator".
- Nav item: `display: flex; align-items: center; gap: 10px; height: 34px; padding: 0 10px; border-radius: 8px; font-size: 14px; color: #b9bcc4` (+ class `hov`); icon 16px. Selected: `background: rgba(255,255,255,.07); color: #ececef`.
- Group headers fill the sidebar width: 13px 500 ink-3 with a 12px chevron, and right-aligned 28px icon actions.
- Sessions and Projects put their archive shortcut to the left of the `+`, visible on section hover or focus within and always visible on touch.
- The Sessions shortcut opens the archive for project-less sessions, and an empty Sessions section shows only its header.
- The Projects shortcut opens archived projects with an Unarchive action, and each project's menu lists Archived sessions directly below Project settings to open that project's archive.
- Project row: 32px, avatar 18px (rounded 5px tile, project colour `#7b61ff` with a white initial "c"), name 14px 500 ink, on the right the orchestrator tree icon button (with a 6px violet activity dot at its top right when the orchestrator is active) and a more-vertical button. Selected project row: `background: rgba(255,255,255,.07)`.
- Session row (indented 14px under the project): 32px, status icon 14px (spinner / idle circle / amber `#f59e0b` question mark, no circle, for needs input / green check for ready), title 14px ink-2 with class `clip`, time 12px ink-3 right. Working title: wrap the title text in `<span class="shimmer">`. Selected: `background: rgba(255,255,255,.07); color: #ececef`. Hover state (draw it on one row in comps): fill + the time replaced by pin and archive icon buttons (24px, ink-3).
- Personal project pins lead the Projects section and collapsed rail. Personal session pins lead their own list, replace the time with a 12px pin, and stay visible above Show more.
- Project and session action menus offer Pin or Unpin and let users move pinned rows up or down. Pointer dragging stays within the pinned rows of the same list. The session actions menu takes the place of the quick pin control, with a 40px trigger on touch.
- Footer: the avatar and account name open a popover with profile details above a divider and red "Log out" below it; the gear opens Settings.
- No Admin group: organization and instance pages live only in Settings. Every `/settings` page (personal, organization, instance) shows the settings navigation in place of the main sidebar and a "Settings" top-bar title, so moving between sections never changes the layout; deep links open there too. Its navigation has three groups, in order: Personal (Account, Agent accounts, Tokens, Notifications), Organization (General, People, Sandboxes, Network, Knowledge, Secrets, Usage and budgets, Data, Audit log) and Instance (Sign-in, Agents and models, Source control), each entry named after its subject, with its own icon and hidden when the user may not open it. Back, and Escape when no dialog, menu or field has it, return to the page Settings was opened from.
- A settings subject that spans several pages shows them as tabs under its title, each page keeping its address (Account: Profile, Your data; People: Members, Teams, Invitations; Sandboxes: Settings, Running; Knowledge: Instructions, Context, Memory; Sign-in: Single sign-on, Provisioning); the navigation entry stays current on every tab, and only the tabs the user may open are listed. A removed page's address redirects to the page that holds its settings, and settings search finds former page and field names, marked "Former name".
- Collapsed desktop sidebar: a persistent 48px rail with Home, main navigation, New task, project avatar tiles, the account avatar and settings gear, with names on hover and keyboard focus; phones keep the full navigation drawer.
- Instance settings: section navigation on the left and rows filling the available content pane, with 28px desktop and 16px phone padding and a prose-width limit for descriptions.

### Top bar (52px, on the ground, not inside the panel)
`display: flex; align-items: center; gap: 8px; height: 52px; padding: 0 12px 0 8px`.
- Board / Orchestrator pages: page title 18px 600 ("Board") or a session tab; then `margin-left: auto` group: search field (280px, 34px tall, `background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.07); border-radius: 9px`, search icon, placeholder "Search through board" ink-3 14px), "Orchestrator" text ghost button with tree icon (+ 6px violet dot when active), primary "+ Task", bell icon button.
- Session pages: session tabs on the left. Tab: `display: inline-flex; align-items: center; gap: 8px; height: 34px; padding: 0 8px 0 10px; max-width: 260px; border-radius: 9px; font-size: 14px`; active tab `background: rgba(255,255,255,.07); color: #ececef; border: 1px solid rgba(255,255,255,.06)`; inactive `color: #8d919a`; agent badge, title (`clip`), more-vertical 14px. Then a `+` icon button. Right group: orchestrator tree icon button, an "Open in editor" icon button (use the monitor icon) with a chevron-down 12px, play button, then the panel switches as a group (list = Info, folder = Files with a count badge, review = Review, globe = Browser; the active one gets `background: #26272c`), a gap of 16px, the panel-right toggle (active), bell. A count badge on the folder icon: absolute 16px circle top-right, `background: #ececef; color: #111214; font: 600 10px/16px Inter`.

- Document tabs (session pages): files, the pull request and the linked issue open as tabs after the session tab, same tab shape (`max-width: 220px`; 14px kind icon, label, 12px close button); the shown one is active, the session tab then goes back to the conversation. Each has a URL under the session (`/files/<path>`, `/pull/<n>`, `/issues/<key>`).
- A document replaces the conversation in the content panel (which stays mounted); Escape and the browser's Back return to it. On phones (<= 640px) it takes the screen under a 48px bar with a 44px back button.
- The side panel's open actions (file tree, Changes "open file", Info pull request and issue) open the document in the center; the panel no longer previews files.

### Inset content panel
`flex: 1; min-width: 0; margin: 0 10px 10px 0; background: #16171a; border: 1px solid rgba(255,255,255,.07); border-radius: 14px; box-shadow: 0 1px 0 rgba(255,255,255,.04) inset, 0 24px 60px rgba(0,0,0,.35); overflow: hidden; display: flex`.
In session pages the panel holds the chat column and, separated by a vertical hairline, the side panel (400px, `background: rgba(255,255,255,.015)`).

### Screen shell (desktop pages)
```html
<div style="min-height: 940px; display: flex; flex-wrap: wrap; background: AMBIENT; font-family: Inter, system-ui, -apple-system, 'Segoe UI', sans-serif; color: #ececef; font-size: 14px; line-height: 20px">
  <nav aria-label="Main" style="flex: 0 0 248px; …sidebar…"></nav>
  <div style="flex: 999 1 640px; min-width: 0; display: flex; flex-direction: column">
    <header style="…top bar…"></header>
    <main style="…inset panel…"></main>
  </div>
</div>
```
At phone width the nav stacks above (flex-wrap); that is acceptable for a comp.

### Board card (kanban)

Empty columns keep their headers with no placeholder, including during a search.

`background: #1e1f23; border: 1px solid rgba(255,255,255,.07); border-radius: 12px; overflow: hidden` (+ hover: border `rgba(255,255,255,.14)`).
Body `padding: 14px 16px; display: flex; flex-direction: column; gap: 10px`: title row (agent badge 22px + title 14px/20px 600 ink, 2 lines max), branch row (branch icon 14px + mono 12.5px ink-3), optional PR row (the pull request's state icon and colour, see Icons, + "#94" 14px 500 ink).
Footer `border-top: 1px solid rgba(255,255,255,.07); padding: 10px 16px; display: flex; align-items: center; gap: 8px; font-size: 13px`: status (spinner or nothing + label in the state colour, 500) and time on the right (ink-3, `num`).
Column header: `display: flex; align-items: center; gap: 10px; height: 52px; padding: 0 16px; border-bottom: 1px solid rgba(255,255,255,.07)`: 8px dot + stage name 14px 500 in the stage colour + count right 13px ink-3. Columns are separated by vertical hairlines; 4 equal columns; cards stack with 10px gap, column padding 12px.

### Hover card (session preview)
Popover style, `width: 300px; padding: 14px 16px`, same content as a board card (title row, branch, PR) with the status line at the bottom, no inner border.

### Starting sessions

- Global New session actions open `/chat/new`, with a centred prompt composer and the same attachment, agent, model and effort controls as an existing chat.
- Sending the first message creates a project-less session named from the prompt, then opens the conversation.
- Project board actions open the New task dialog for task and repository settings.
- When no agent can start a chat, the prompt page links to Agent accounts settings.

### Composer
`background: #1e1f23; border: 1px solid rgba(255,255,255,.08); border-radius: 18px; padding: 14px 14px 10px 18px; box-shadow: 0 8px 30px rgba(0,0,0,.25)`.
- Textarea area: `<textarea aria-label="Message" rows="2" placeholder="Ask anything about this project" style="width: 100%; resize: none; border: 0; outline: 0; background: transparent; color: #ececef; font-size: 15px; line-height: 24px"></textarea>`.
- Bottom bar `display: flex; align-items: center; gap: 6px`: `+` icon button (32px), [working only: 16px spinner ring `stroke: #6aa5ff`], model pill (`height: 32px; padding: 0 10px; border-radius: 8px; background: rgba(255,255,255,.06)`; agent badge 18px, "Opus 5.5" 14px 500 ink, effort "Xhigh" 14px ink-3 when not default), spacer, approval dropdown (shield icon + "Auto" + chevron, ghost, ink-2), send button 34px circle (`background: #ececef; color: #111214`, arrow-up; disabled: `background: #3a3c43; color: #8d919a`). While the agent works the placeholder reads "Next message you send will be queued" and the send button becomes a stop button (34px circle `#ececef`, a 10px `#111214` rounded square inside, aria-label "Stop").
- Under it, optionally, the project strip: `margin: -1px 14px 0; padding: 10px 14px; background: #191a1e; border: 1px solid rgba(255,255,255,.07); border-top: 0; border-radius: 0 0 14px 14px`, folder icon + "cctf-2" ink-2.

### Model picker popover (opens upward over the composer)
Popover, `width: 320px; padding: 8px`. Search field at the top (36px, surface `#1e1f23`, radius 9, search icon, "Search agents and models"). Agent row: 18px agent marks in 40px controls (selected control on `#2e3036`), tooltip "Codex" under a hovered tile (small popover chip), filter/settings icon right. Divider. Model rows 40px, radius 8, 14px ink; selected `background: #2e3036`. Divider. "Effort" row: label ink-3 when default ("Default" ink-3) or ink, value right + chevron-right.
Chat shows only agents available to the current user. When no agent can be selected, the picker offers one link to Agent accounts.
Agent options (the same before and after the sandbox starts: in New chat, New task, the Orchestrator home and a running session; shown for what the selected model takes, and for what its agent can apply when nothing was read about the model yet): the effort submenu ends with a separator and an "Ultracode" switch row (title "Claude Code’s own workflows, at any effort level"); under the effort row, a divider and a footer row: a 28px lightning toggle on the left ("Fast mode", tooltip "Fast mode: faster replies from the same model, at a higher usage cost", filled icon on surface-3 when on) and the "Auto-compact" segmented control on the right (Auto | 200k | 500k | 1M; a disabled "Auto" when the agent has windows but the model does not). The pill adds a 12px filled lightning when fast mode is on.
Claude Code models: Fable 5.2, Opus 5.5, Opus 5.5 (1M context), Sonnet 5.5. Codex models: GPT-6.2-Astra, GPT-6.2-Sol, GPT-6.1 Terra, GPT-6.1-Sol. Effort values: Default, Low, Medium, High, Xhigh.
Approval menu items: "Ask me" (asks before anything that changes a file, runs a command or uses the network), "Auto (default)" (for Claude Code: its own judgement, safe actions run, unclear ones ask, dangerous ones are refused and you are told; for other agents, or without it: edits run, commands, deletions and network ask), "Never ask" (runs everything without asking), each with a one-line ink-3 description from `APPROVAL_MODE_INFO` / `approvalModeDescription`.

### Chat blocks (column max 760px, 15px/24px)
- User message: right-aligned for the viewer and left-aligned for other senders. Use a bubble with `max-width: 80%; background: #26272c; border-radius: 14px; padding: 10px 16px; color: #ececef`; actions under it on hover (copy, undo) 28px icon buttons ink-3.
- Agent text: unboxed paragraphs, ink, 15/24, gap 12px between blocks. Inline code chip: `class="mono"` `font-size: 13px; color: #8fb8ff; background: rgba(110,160,255,.10); padding: 1px 6px; border-radius: 6px`. File chip: same plus a 12px file icon before the path.
- Markdown code block: surface, hairline, radius 10, with a 28px copy icon button (ink-3, surface-2 fill) fixed at its top-right corner (40px on phones); a line that is too long scrolls sideways under it.
- Markdown alert (`> [!NOTE]`...): a 3px left rule and a 16px icon + label in the kind's hue, 500 weight: note blue (info), tip green (lightbulb), important violet (message-alert), warning orange (triangle-alert), caution red (octagon-alert); the text below stays ink.
- Markdown read as a document (an issue or pull request body, a Markdown file): h1 26/32 and h2 20/28 with a strong hairline under them, h3 17/24, h4 body size, h5 13px, h6 13px ink-3; gap 16px between blocks; a separator is a 3px rounded bar in the strong hairline colour. In chat the headings stay 18, 17, then body size, without rules.
- Markdown drawing (formula block, diagram, map, 3D model): the drawing replaces its code block once drawn, with a 12px ink-3 text button "Show source" / "Show diagram" under it, right-aligned; a drawing that fails keeps the code block and a 12px ink-3 line saying so. Map and 3D view: 360px high (280px on phones), radius 10, hairline.
- Mermaid diagram: drawn with the theme's tokens, never the library's palette: shapes surface-2 with an ink-3 border, text ink, lines ink-2, notes surface-3; pie slices in the status hues in the order blue, green, orange, violet, pink, red, with the on-light ink for the labels on them.
- Markdown `kbd`: mono 0.86em, surface, strong hairline with a 2px bottom edge, radius 4. `mark`: orange 25% fill, ink. Colour in inline code: an 8px round dot of that colour after the text, inside the chip.
- Collapsed line (tool calls, worked for, claimed PR): `display: inline-flex; align-items: center; gap: 8px; font-size: 14px; color: #8d919a` with a leading 15px icon when it is a single action ("Listed sessions", "Wrote r5.md", "Ran sp", "Created branch …") and a trailing chevron-right 12px (chevron-down when expanded). Grouped: "Ran 2 tool calls". Turn fold: "Worked for 52s".
- Expanded command block: `background: #1e1f23; border: 1px solid rgba(255,255,255,.07); border-radius: 12px; overflow: hidden`; command part `padding: 12px 16px; class mono; font-size: 12.5px; line-height: 20px; color: #ececef; white-space: pre; overflow-x: auto`; output part under a hairline, same but `color: #b9bcc4`.
- Orchestrator message inside a worker chat: row with the orchestrator badge 18px, "Orchestrator" 15px 600 ink, the message inline after it, time 12px ink-3 right; long ones end with "Show more" + chevron-down (ink-3).
- Message actions row: copy, undo, fork icon buttons (28px, ink-3) + time 12px ink-3.
- Plan card: `border: 1px solid rgba(255,255,255,.09); border-radius: 12px; padding: 14px 18px`; header: plan icon, "Plan" 15px 600, right "2/5" ink-3 `num` + chevron-up. Step row 36px: icon 16px + text 15px. Pending: dashed circle (`<circle cx="12" cy="12" r="8" stroke-dasharray="3 3">` ink-3), text ink-2. In progress: blue spinner, text ink. Done: green filled circle with a check (`fill: rgba(69,208,143,.15)`, stroke `#45d08f`), text ink-3 with `text-decoration: line-through; text-decoration-color: rgba(255,255,255,.25)`.
- Spawned agents: header line "Spawned 4 agents" collapsed line; expanded: fork icon + "Spawned 1 agent" then child rows 36px: spinner/status icon, session title 15px ink, status text right in its colour (14px).
- Worker reports: show a sentence-case state chip, note and optional pull request below the board or worker-list row. The orchestrator header opens the Workers list.
- Files changed card: surface card radius 12: header row "3 files changed" 14px ink-2 + "Review" ghost link right; file rows 40px: file icon ink-3, folder part ink-3 + name ink (14px), `+3` green `−1` red (mono 13px) right.
- Background task strip (just above the composer): `display: flex; align-items: center; gap: 10px; margin: 0 14px; padding: 10px 14px; background: #1b1c20; border: 1px solid rgba(255,255,255,.07); border-bottom: 0; border-radius: 12px 12px 0 0`; terminal icon, text 14px ink, duration ink-3 `num`, stop button (14px rounded square icon, ink-2, aria-label "Stop task").
- Jump to latest: 36px circle, popover style, arrow-down, centred above the composer.

User messages show a compact initials avatar and sender name when another person can write in the session or the sender differs from the viewer. Use the sender name as the accessible message label when shown.

### Side panel sections (400px, padding 18px 20px, sections separated by 28px)

Section header: 15px 500 ink-2 + chevron-down 14px ink-3 right.
- People lists the owner and invited collaborators with initials avatars and compact access labels. Invitation managers can search project members and remove collaborators.
- Pull request: branch line (branch icon + mono 13px `ao/speed-trap/root → main`, arrow and `main` ink-3). PR card (surface, radius 12, padding 16): title 15/22 600; "PR #95 ↗" 14px + "open" pill (`font-size: 12px; padding: 2px 8px; border-radius: 999px; background: rgba(255,255,255,.07); color: #b9bcc4`); head → base mono 13px ink-2; author line; "50 files · +862" mono 13px with the number green. Hairline. Status rows: dot 8px + label 14px 500 in colour (+ ↗) and an ink-3 13px explanation under it; "View review details ↗" link underlined ink-2.
- Commits row: commit icon + "3 commits" ink + "pushed" ink-3 13px, right "+862 −0" mono green/red + chevron-right.
- Session controls: rows 44px, label 14px ink + info icon 14px ink-3, toggle right.
- Worker reports: collapsible section with newest report first, showing its state, note, time and optional pull request.
- Activity: timeline rows 40px: 6px dot (blue for current "Working", ink-3 otherwise), label 14px ink (verb) + detail ink-3 `clip`, time right mono 12px ink-3 ("8m ago"). Current state first.
- Account / usage: "Account" 13px ink-3 + `you@example.com` right ink-2. Then usage meters (below).

### Usage meter with pace marker (the user's favourite detail)
The fill shows how much of the weekly limit is used; a vertical white tick shows how far through the week we are ("now"). Fill left of the tick = under pace (safe); fill past the tick = burning faster than the week.
```html
<div style="display: flex; flex-direction: column; gap: 6px">
  <div style="display: flex; align-items: baseline; gap: 8px; font-size: 13px"><span style="color: #ececef">Weekly</span><span style="color: #8d919a">Resets Fri 19:00</span><span class="num" style="margin-left: auto; color: #b9bcc4">8% used</span></div>
  <div style="position: relative; height: 18px; display: flex; align-items: center">
    <div style="position: relative; width: 100%; height: 8px; border-radius: 999px; background: rgba(255,255,255,.08); overflow: hidden"><div style="width: 8%; height: 100%; border-radius: 999px; background: #6aa5ff"></div></div>
    <div title="Now: day 6 of 7" style="position: absolute; left: 85.7%; top: 0; width: 2px; height: 18px; margin-left: -1px; border-radius: 1px; background: #ececef; box-shadow: 0 0 0 2px #16171a"></div>
  </div>
  <div style="position: relative; height: 16px"><span class="num" style="position: absolute; left: 85.7%; transform: translateX(-50%); font-size: 12px; color: #8d919a; white-space: nowrap">Now: day 6 of 7</span></div>
</div>
```
Fill colour: blue `#6aa5ff` when used% ≤ elapsed%, orange `#f2a43a` when used% > elapsed% (ahead of pace), red `#f26d6d` when used% ≥ 90%. Show a second meter for the "Fable" model line ("Weekly · Fable").

### Notifications popover
Popover anchored under the bell, `width: 440px`, max-height with scroll. Header `padding: 14px 18px; border-bottom: hairline`: bell icon, "Notifications" 15px 600, count badge (`font: 500 12px/18px 'JetBrains Mono'; padding: 0 7px; border-radius: 6px; background: rgba(255,255,255,.08); color: #b9bcc4`), "Clear all" ghost ink-2 right. Items `padding: 14px 18px; display: grid; grid-template-columns: 22px minmax(0,1fr) auto; column-gap: 12px; border-bottom: hairline`: type icon (orange message for needs input, green double-check for review complete, pink for CI failed, blue for PR opened), title 15px 500 ink (+ external icon when it links a PR), description 14px ink-3, context line 13px ink-3 `clip` ("cctf-2 · Forensics medium : reflet…"), time right ink-3 13px. Unread item: `background: rgba(255,255,255,.04)`. Empty state: centred 44px rounded tile (`background: #26272c`) with a double-check icon, "No notifications yet." 14px ink-3; "Clear all" greyed (ink-4).

### Project settings

- Access labels organization-wide visibility “Everyone in the organization” and limited visibility “Private”.
- Project settings fill the content pane on desktop and the screen on phones, with tab navigation on the left on desktop and as a separate screen on phones.
- Eight tabs, in this order: General (name, avatar, session prefix, danger zone), Repositories (repositories, default branch, merge rules, auto review), Access, Agents (roles, then MCP servers and Cues sections), Sandbox (image, size, idle stop, extra hosts, shared orchestrator sandbox, setup and cleanup scripts), Environment, Memory, Integrations (issue tracker, chat notifications, webhooks). An old `settingsTab` id (scripts, mcp, cues, notifications, issue-tracker, webhooks) opens the tab that now holds it, and the URL is rewritten to it.
- The active tab scrolls below its title as one scroll area; a merged part keeps its own section heading. The scripts' Save changes bar closes the scripts section of Sandbox.
- General ends with a Danger zone row and a red Archive project button that opens a confirmation with a secondary Cancel.

### Inherited field
A setting a scope may leave empty (`ui/InheritedField.tsx`). Under the field, one 13px ink-3 line: while it inherits, the level and the value, the value 500 ink-2 ("Organization default: 2 vCPU."), then "Set in <page>" as an underlined ink-2 link to the page that sets it, or who sets it when no page does ("Server default. Set by the server administrator."); an empty text field shows the inherited value as its placeholder. Once set, "Overrides the organization default of 2 vCPU." and a secondary xs "Reset to inherited" button (no button for viewers who cannot edit). The link and the button are 40px tall on phones.

### Command palette and keyboard shortcuts dialog
Opened with Cmd+K (macOS) or Ctrl+K, and "?" for the shortcuts dialog (not while focus is in a text field). Same surface for both, adapted from agent-orchestrator (Apache-2.0): the veil of the modal (`rgba(8,9,11,.45)` + class `veil`), then a frosted panel (`.frost`, radius 16, `--shadow-modal`, hairline `--color-line-raised`) `width: min(640px, 100% - 32px)`, centred, top at 12vh, `max-height: min(560px, 76dvh)`, no title row and no open animation (a keyboard tool opened many times a day). On phones (≤ 640px) it is a full-width sheet flush with the top edge (`max-height: 85dvh`, no top radius) and the footer is hidden.

Search bar `padding: 12px 16px`, bottom hairline: 16px search icon (`ink-3`) and a 14px borderless input (16px on phones, so iOS does not zoom). Results: a group heading (`padding: 10px 16px 4px`, 12px 500, `ink-3`), then rows `min-height: 40px` (44 on phones), `margin: 0 8px`, `padding: 4px 10px`, radius 8, 14px/20px `ink`. A row is a 16px leading icon or a session's activity icon (`ink-3`, `ink` when selected), the title, the context in 13px `ink-3` after it, and at the end the row's keys as bare glyphs (13px, `ink-3`; `⌘K` on macOS, `Ctrl+K` elsewhere). The selected row has `--color-selected`; the pointer moves the selection. What the query matched is drawn 600 weight in `ink`. Groups, in this order: Recent sessions (empty query only), Actions, Navigation, Sessions, Settings (the last two only while searching). The archives are pages in Navigation (archived sessions, archived projects, each project's archive), not a group of results. Footer: 40px, top hairline, `--color-hover` fill, 12px `ink-3`: key caps (18px high, radius 6, `--color-line-strong` border, `--color-field` fill) with "Navigate", "Open", "Close". States: "Loading…" with the idle spinner under the rows that are there, "No results" with a one-line hint.

Keys: Up and Down move the selection and wrap, Home and End jump, Enter runs the row (not while an input method composes text), Escape closes. The shortcuts dialog has the same bar and rows without selection: a section heading per group (General, Navigation, Chat, Board, then others alphabetically), the shortcut's name and its keys at the end, alternatives separated by "/".

### Automation starters (Automations page)
Starters are templates that prefill the editor: when the project has no automation, a "Start from a template" section lists them as tiles under the intro (18px icon, title 14px 500, description 13px ink-3, a 12px trigger line; one column on phones, two from 700px, three from 1000px), and the "New automation" button is a menu button (chevron) whose first item is "Blank automation", followed by the starters with their trigger as description. Picking one opens the editor prefilled and creates nothing until the user saves; a starter saves paused (the editor's "Enabled" switch starts off, a blank automation's starts on), and its prompt box shows nine lines.

### New project

- Start with a connected repository or a repository URL, suggest the name from the selected repository, and leave the default branch editable with automatic detection.
- Place workspace folder, additional repositories, branch prefix, visibility and colour in the collapsed More options disclosure.
- Open More options when an invalid field is inside it and focus the first invalid field.
- Keep Cancel and Create project visible at 390 × 844 after repository entry, with a scrollable form above the actions.

## Artifact catalog

- The command palette opens Artifacts across the current organization and readable personal sessions. The project Artifacts page links to the catalog with its current project and session filters.
- The toolbar has filename search, project, session and type filters, and a gallery/list switch. Gallery cards use 16:9 thumbnails above a clipped filename and source, with two columns at 390 px.
- Activating a card opens a focus-managed preview with the producing session link. Images display as images, text formats show a plain-text excerpt, and other files show an icon and size. Escape returns focus to the card.

## First task funnel

On Home, a bordered stepper card guides the user through project access,
repository access, agent sign-in and a first task. Show one action for the
current step, plus a secondary Skip. Where someone else must act, say who
the user should ask. Completed and dismissed funnels leave Home. The last
action opens an editable example in New Chat. Keep the card and its
sentence-case controls readable at 390 px, with 40 px touch targets.
