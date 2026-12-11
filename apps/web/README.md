# @app/web

React single-page app, installable as a PWA: login, session list, live
session view. Built with Vite, React 19, TanStack Router (code-based route
tree, no codegen), TanStack Query and Tailwind 4. The built output
(`apps/web/dist`) is served by `@app/server` at `/`, with an SPA fallback to
`index.html`.

## Structure

```
index.html                  HTML shell (name filled in at build time)
vite.config.ts              plugins, @app/protocol alias, /api proxy, __ORCH_DEV_ROUTES__
vitest.config.ts            unit tests (node environment; component tests opt into jsdom)
vite-plugins/web-manifest.ts  generates manifest.webmanifest from APP_DISPLAY_NAME / APP_SLUG
scripts/generate-icons.mjs  writes public/icons/*.png (zlib only, no dependency)
scripts/screenshots.mjs     screenshot harness (see "Screenshots")
scripts/shots.ts            the shots it takes: name, route, viewports, mockup
scripts/load-app-module.ts  loads TS modules (fixtures, shots) for the harness with Vite
public/icons/               PWA icons (192, 512, maskable 512, apple-touch, favicon)
test/fixtures.ts            protocol-valid event builder for tests
test/fixtures/v2/           V2 sample content (SPEC.md), built through the protocol schemas, and a mock API
test/dom.tsx                render / press / click helpers for component tests
src/
  main.tsx                  React root, providers
  router.ts                 route tree, router, query client (global 401 handling)
  routes/                   root (errors, 404), login, authed layout, session list, session view,
                            dev-ui (/dev/ui, dev builds only)
  components/               Button, TextField, StatusBadge, Disclosure, CreateSessionForm,
                            SessionHeader, Composer, timeline/* (item views, tool and permission cards)
  ui/                       V2 design system: theme.css (tokens), fonts.css, one primitive per file
  dev/ui-gallery/           the /dev/ui gallery (every primitive in every state)
  lib/
    http.ts                 fetch wrapper: cookie, JSON content type, ApiRequestError
    api.ts                  one function per REST route, responses validated with protocol schemas
    queries.ts              query keys and options
    event-log.ts            merge events by seq (dedupe, order)
    timeline.ts             pure fold SessionEvent[] -> timeline items (unit tested)
    use-session-stream.ts   EventSource hook (replay + live, status frames -> query cache)
    use-stick-to-bottom.ts  auto-scroll when the user is near the bottom
    format.ts, status.ts    display helpers
```

## Development

```bash
pnpm --filter @app/web dev        # Vite on http://localhost:5173
pnpm --filter @app/web test       # unit tests
pnpm --filter @app/web build      # tsc --noEmit, then vite build into dist/
pnpm --filter @app/web preview    # serve dist/ (also proxies /api)
pnpm --filter @app/web icons      # regenerate public/icons after changing the glyph
pnpm --filter @app/web screenshots -- --out /tmp/shots   # see "Screenshots"
```

The dev and preview servers proxy `/api` (including the SSE stream) to
`http://localhost:3000`, so run the server there first. Set
`ORCH_WEB_API_TARGET` to proxy elsewhere. The session cookie is HTTP-only and
set by the server; the app never reads it.

`@app/protocol` is aliased to `packages/protocol/src/index.ts`, so the protocol
does not need to be built first.

## How the session view works

- One `EventSource('/api/sessions/:id/stream')` per open session. It replays
  every event, then follows live. The browser resends `Last-Event-ID` when it
  reconnects by itself; if it gives up (non-200 answer), the app opens a new
  stream after 3 s with `?after=<last seq>`. The stream is closed on unmount
  and after a terminal event.
- `session-event` frames are validated with the protocol schema and merged by
  seq (duplicates dropped, order kept). `status` frames replace the session's
  query data, which drives the header and the composer.
- The timeline is a pure fold (`src/lib/timeline.ts`) recomputed from the
  event list.

## PWA

`manifest.webmanifest` is generated at build time (and served by the dev
server) from `APP_DISPLAY_NAME` and `APP_SLUG`, so renaming the project needs
no change here. `index.html` uses `%APP_DISPLAY_NAME%` placeholders filled by
the same plugin. The icons are a name-agnostic glyph. iOS gets an
apple-touch-icon and the `apple-mobile-web-app-*` meta tags.

There is no service worker yet: no offline support and no push notifications.
The app installs ("Add to Home Screen") and runs standalone, but needs the
network.

## V2 design system

The V2 design is specified in `docs/design/v2/SPEC.md` (tokens, canonical
components, icons) with HTML previews in `docs/design/v2/preview/`. Its code
lives in `src/ui/`:

- `theme.css`: every SPEC token as a Tailwind 4 theme variable, so each is
  both a CSS custom property (`var(--color-ink-3)`) and a utility
  (`bg-panel`, `text-ink-3`, `border-line`, `rounded-card`, `shadow-popover`,
  `text-chat`, `w-sidebar`, `max-w-chat`, `bg-ambient`). Status hues are
  `blue`, `pink`, `orange`, `green`, `red`, `violet` (`text-blue`, `bg-green`).
  It also defines SPEC's helper classes (`mono`, `num`, `hov`, `frost`, `veil`,
  `clip`, `spin`, `shimmer`, `think`, with the reduced-motion rules) and
  `v2-sr-only`.
- Base styles (V2 font, ink, link colours, `:focus-visible` outline, default
  font smoothing) apply inside an element with the `v2` class only, so the
  screens that predate V2 look unchanged until they move into the new shell.
  A V2 page root uses `v2 v2-page bg-ambient`; overlays render into a `.v2`
  portal by themselves.
- `fonts.css`: Inter and JetBrains Mono, self-hosted (pinned
  `@fontsource-variable/*` packages, variable weight, woff2, latin and
  latin-ext only). Nothing is fetched from a font CDN. A face is only
  downloaded when text on the page uses it.
- One primitive per file: `Icon` (every SPEC icon, typed `name`),
  `BrandGlyph`, `Wordmark` (name from `APP_DISPLAY_NAME`), `AgentBadge`,
  `StatusDot`, `Spinner`, `IdleCircle`, `ThinkingIndicator`, `Button`,
  `IconButton`, `Toggle`, `SegmentedControl`, `DropdownTrigger`, `Menu`,
  `Popover`, `Modal`, `Tooltip`, `HoverCard`, `TextField`, `SearchField`,
  `Textarea`, `Chip`, `Pill`, `CountBadge`, `Card`, `SectionHeader`,
  `SettingsRow`. `PopoverSurface`, `ModalSurface`, `MenuItemView` and
  `TooltipChip` are the overlays' looks without behaviour (static previews).
  Overlays share `use-anchored-position.ts` (placement, flip, viewport clamp),
  `use-dismiss.ts` (Escape and press outside, nested overlays close top first)
  and `use-focus-return.ts`.

### Gallery (`/dev/ui`)

Every primitive in every state. The top half mirrors
`preview/V2Foundations.html`; the bottom half shows each component's states,
with live menus, popover, modal, tooltip and hover card to try the keyboard.
It is compiled in only when `__ORCH_DEV_ROUTES__` is true: always with
`pnpm --filter @app/web dev`, and in a production build only with
`ORCH_WEB_DEV_ROUTES=1` (the screenshot harness sets it; never deploy such a
build). Otherwise `/dev/ui` is a 404 and the gallery code is not in the bundle.

## Screenshots

`scripts/screenshots.mjs` takes the screenshots attached to web pull requests.
It builds the app with the dev routes into a temporary directory, serves it
with `vite preview` on a free port, and opens each shot of `scripts/shots.ts`
in Chromium at 1440 × 940 (desktop) and 390 × 844 (mobile): dark colour
scheme, Paris time zone, clock frozen at the fixtures' "now", animations
stopped. `/api/*` is answered from `test/fixtures/v2` by request
interception (`mockApiResponse`; the fixtures and the shot list are loaded with
Vite's `runnerImport` and the `@app/protocol` source alias,
`scripts/load-app-module.ts`, so they use the protocol at runtime without a
protocol build), and
`EventSource` is replaced in the page by
a stand-in that replays the fixture streams (Playwright cannot keep a
response open). No request leaves the machine. A shot that names a `mockup`
(a file of `docs/design/v2/preview`) also gets that design file shot at the
same viewport, for side-by-side comparison. It never runs in `pnpm test` or
CI.

```bash
pnpm --filter @app/web exec playwright install chromium   # once
pnpm --filter @app/web screenshots -- --out /tmp/orch-run/shots/my-pr
```

Options: `--out <dir>`, `--only <shot>` and `--viewport <desktop|mobile>`
(both repeatable), `--mockup <file.html>` to shoot another design file
(repeatable; tried as given, from the current directory, from the repository
root, then as a bare name in `docs/design/v2/preview`, so
`--mockup V2MobileBoard.html` works), `--mockup-viewport <desktop|mobile|both>`
(default: mobile when the file name contains "Mobile", else desktop),
`--no-mockups` (skip the shots' own mockups), `--no-app` (mockups only),
`--scale <n>`. The script exits with 1 when an app page or a mockup throws.

Files are named `<shot>-<viewport>-<width>-app.png` and
`<shot>-<viewport>-<width>-mockup.png` (a `--mockup` file is named after it:
`V2MobileBoard.html` gives `mobile-board`), so an app shot and its mockup sort
next to each other.

**Add a route**: add an entry to `SHOTS` in `scripts/shots.ts` (`name`,
`route`, the `mockup` it implements such as `V2Board.html`, and if needed
`viewports`, `fullPage`, `authenticated: false` for a logged-out page,
`waitFor` for a selector). Name it after the mockup (`board` for
`V2Board.html`). If the screen needs data the fixtures
do not have yet, add it to `test/fixtures/v2` through the protocol schemas
(`parse`, so defaults apply) and extend `fixtures.test.ts`, which validates
every fixture and mock answer against the protocol schemas. The fixtures
already have the `cctf-2` project, its board (`buildBoard`), SPEC's workers
with pull requests and activity, and the drivers' models.

**Publish** in a pull request description:

```bash
/tmp/orch-run/publish-screenshots.sh <pr-number> /tmp/orch-run/shots/my-pr
```

It pushes the PNGs to the `pr-screenshots` branch and prints Markdown image
links to paste.
