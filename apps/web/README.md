# @app/web

React single-page app, installable as a PWA, in the V2 design: login, the
screen shell (sidebar, top bar, inset panel; drawer and sheets on phones),
projects and their sessions in the sidebar (live over the project stream),
the project and archived pages, the live session page and the "New task"
and "New project" dialogs. Built with Vite, React 19, TanStack Router (code-based route
tree, no codegen), TanStack Query and Tailwind 4. The built output
(`apps/web/dist`) is served by `@app/server` at `/`, with an SPA fallback to
`index.html`.

## Structure

```
index.html                  HTML shell (name and theme colour filled in at build time)
vite.config.ts              plugins, @app/protocol alias, /api proxy, __ORCH_DEV_ROUTES__
vitest.config.ts            unit tests (node environment; component tests opt into jsdom)
vite-plugins/web-manifest.ts  manifest.webmanifest from APP_DISPLAY_NAME / APP_SLUG and the ground token
scripts/generate-icons.mjs  writes public/icons/*.png (zlib only, no dependency)
scripts/screenshots.mjs     screenshot harness (see "Screenshots")
scripts/shots.ts            screenshot contract and discovery
scripts/load-app-module.ts  loads TS modules (fixtures, shots) for the harness with Vite
public/icons/               PWA icons (192, 512, maskable 512, apple-touch, favicon)
test/fixtures.ts            protocol-valid event builder for tests
test/fixtures/v2/           V2 sample content (SPEC.md), built through the protocol schemas, and a mock API
test/dom.tsx                render / press / click helpers for component tests
test/app.tsx                renders the whole app against the mock API (fetch and EventSource stubs)
src/
  main.tsx                  React root, providers (query client, shell extensions, router)
  router.ts                 route tree, router and query client factories (global 401 handling)
  app/
    registry.ts             discovers shell contributions and builds the ordered route and extension lists
    shell-route.tsx         pathless layout route (login check, AppShell, registered dialogs)
  routes/                   app-level routes: root (V2 page root, 404, errors), dev-ui (/dev/ui)
  shell/                    the screen shell (see "Layout"); imports no feature
  features/
    <feature>/              feature code and optional register.ts, shots.ts and fixtures.ts
  ui/                       V2 design system: theme.css (tokens), fonts.css, one primitive per file
  dev/ui-gallery/           the /dev/ui gallery (every primitive in every state)
  lib/                      shared, feature-agnostic code:
    http.ts                 fetch wrapper: cookie, JSON content type, ApiRequestError
    event-log.ts            merge events by seq (dedupe, order)
    use-session-stream.ts   EventSource hook (replay + live + resume); the caller handles status frames
    session-event-signal.ts the batches the stream receives, for views that react to them (Files refresh)
    session-frame-signal.ts the stream's `pull-request` and `reviews` frames, for the side panel tabs
    session-events-context.ts the page's events, for the side panel (Info activity, live usage)
    use-stick-to-bottom.ts  keeps a scroll container at the bottom when the user is there,
                            tells when content arrived out of view ("Jump to latest")
    use-now.ts              one shared clock for relative times ("5m", "Thinking · 12s")
    format.ts, status.ts    display helpers (V2 status labels and hues)
```

A feature folder owns its REST calls (`api.ts`), query keys and options
(`queries.ts`), pages, routes and components. Put feature-specific notes
in that folder's README. `src/lib` holds feature-agnostic code.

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

## Layout

The screen shell (`src/shell`, docs/design/v2/SPEC.md "Screen shell") is the
layout route of every signed-in page:

```
AppShell (h-dvh, on the ambient ground)
  Sidebar 248px: header (hide button, glyph + name) · nav items · sections · footer
  page column:
    TopBar 52px: sidebar button · page content (title, session tab) · actions · end
    ContentPanel: the inset rounded panel (<main id="main">)
      session pages: chat column (max 760px, centred) | SidePanel 400px
```

- The page renders `TopBar` and `ContentPanel`; the shell renders the sidebar
  and the drawer. `TopBar` takes the page's left content as children, an
  optional `leading` (the phone back button) and `end` (the side panel
  switches).
- Layout preferences are kept in `localStorage` under `shell.*`
  (`sidebarOpen`, `sidePanelOpen`, `sidePanelTab`, `group.<id>.open`): never
  data. The side panel starts open at 1200px wide and above. It sits beside
  the chat only when the window leaves room for both (1140px with the
  sidebar, 902px without); otherwise its switches open it as the sheet.
- The phone drawer and the panel sheet close whenever the page changes,
  including navigation from code (a task created from the drawer).
- **Phones (640px and below)**, as in the three mobile mockups: the sidebar
  becomes a modal drawer opened from the top bar's sidebar button; the top bar
  is compact (44px buttons, title over a status line on session pages, a back
  button to the session list); the content panel is full-bleed; the side panel
  opens as a bottom sheet with a tab bar. The `mobile:` CSS variant
  (`index.css`) and `useIsMobile` use the same media query. Touch targets are
  at least 40px there.
- **Accessibility**: landmarks `nav[aria-label="Main"]`, `header`, `main`
  (and `aside` for the side panel); a "Skip to content" link; every control is
  a button or link with an accessible name; dialogs, the drawer and the sheet
  trap focus, close on Escape and give focus back; hiding the sidebar moves
  focus to the button that shows it again; animations stop under
  `prefers-reduced-motion` (theme.css); text uses the token inks only.

## Extension points

Add a `register.ts` to the feature folder and default-export an object
that satisfies `FeatureRegistration` from `src/app/registration.ts`.
`src/app/registry.ts` discovers those modules eagerly, including nested
features. Each entry needs a numeric `order` within its list. Lower values
come first, with the id breaking ties. Leave gaps to make room for later
entries. Ids are unique within each list, and route paths are unique across
the app.

| Contribution       | Entry fields besides `order`                                        |
| ------------------ | ------------------------------------------------------------------- |
| `shellRoutes`      | `{ route }`, whose parent is `shellRoute`                           |
| `publicRoutes`     | `{ route }`, whose parent is `rootRoute`                            |
| `navItems`         | `{ id, label, icon, link: linkOptions({ to }) }`                    |
| `sidebarSections`  | `{ id, Component }`, usually using `SidebarGroup`                   |
| `sidebarFooter`    | `{ id, Component }`                                                 |
| `topBarActions`    | `{ id, Component }`, receives `{ page, compact }`                   |
| `sidePanelTabs`    | `{ id, label, icon, Component }`, receives `{ sessionId }`          |
| `dialogs`          | `{ id, Component }`, mounted once for the signed-in layout          |
| `chatBlocks`       | `{ id, promptSources, Prompt, rows, Row, useToolLabel }`            |
| `projectMenuItems` | `{ id, label, icon, onSelect(projectId) }`, in a project row's menu |

A top-bar action returns nothing where it doesn't apply. The `page` prop
identifies a standalone page, project, or session. Side panel tabs can
supply `useBadge`, a `Toolbar`, and `fill: true` for edge-to-edge content.
The first tab is the default. Dialog hosts survive layout changes that
remove the triggers that opened them. A chat block adds to the session
chat (every field optional): `Prompt` draws the prompts whose source kind
is in `promptSources` instead of the user's bubble, `rows(events)` derives
rows (`{ key, seq, ts, turnId, data }`, data plain JSON) that `Row` draws
in seq order among the timeline's items (a folded turn keeps them in
sight), and the hook `useToolLabel(sessionId, call)` gives the collapsed
line of the tool calls it knows (null for the others).

### Adding a feature

A hypothetical `src/features/example/` can contain its page, screenshot,
mock endpoint, and README. In `route.tsx`, create `exampleRoute` with
`createRoute({ getParentRoute: () => shellRoute, path: '/example', component: ExamplePage })`.
Keep the route type declaration alongside its registration so TanStack
can type-check links and navigation.

```ts
// src/features/example/register.ts
import type { FeatureRegistration } from '../../app/registration';
import { exampleRoute } from './route';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    example: typeof exampleRoute;
  }
}

export default {
  shellRoutes: [{ route: exampleRoute, order: 60 }],
} satisfies FeatureRegistration;
```

In that same folder, `shots.ts` can default-export
`[{ order: 110, shots: [{ name: 'example', route: '/example' }] }]`
using `ShotGroup` from `scripts/shots.ts`. If the page uses `GET /api/example`,
its `fixtures.ts` can contribute the endpoint and a schema-checked sample.

```ts
// src/features/example/fixtures.ts
import type { FixtureContribution } from '../../../test/fixtures/v2/contracts';
import { json } from '../../../test/fixtures/v2/responses';
import { example, exampleSchema } from './example-data';

export default {
  routes: [{ method: 'GET', path: '/api/example', respond: () => json(200, example) }],
  samples: [{ name: 'example', schema: exampleSchema, value: example }],
} satisfies FixtureContribution;
```

Fixture modules can live inside `src/features/` or under
`test/fixtures/v2/<feature>/`. The fixture test validates the discovered
samples and session and project streams. Reuse the `cctf-2` project, sample
sessions and clock from `test/fixtures/v2/shared/`. Use the fixture owner's
module when importing a new sample by name. Both `renderApp` and the
screenshot harness pick up the routes automatically. Feature-specific
mock state can be declared by augmenting `MockApiOptions` and supplied
with `mock` on a shot or `renderApp` call. For logged-out endpoints set
`public: true`. A route can supply `update` for state changes in the test
app, such as a successful login.

## PWA

`manifest.webmanifest` is generated at build time (and served by the dev
server) from `APP_DISPLAY_NAME` and `APP_SLUG`, so renaming the project needs
no change here. Its theme and background colours, and the `theme-color` meta
tag, are the ground token (`--color-ground` in `src/ui/theme.css`), read at
build time. `index.html` uses `%APP_DISPLAY_NAME%` and `%THEME_COLOR%`
placeholders filled by the same plugin. The icons are a name-agnostic glyph. iOS gets an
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
  font smoothing) apply inside an element with the `v2` class. The root route
  wraps every page in `v2 v2-page bg-ambient`; overlays render into a `.v2`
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
  Overlays share `use-anchored-position.ts` (placement above or below, or
  `right-start` beside a list row; flip, viewport clamp),
  `use-dismiss.ts` (Escape and press outside, nested overlays close top first)
  and `use-focus-return.ts`.

### Gallery

`/dev/ui` shows each primitive in every state, with live overlays for
keyboard testing. Development routes are enabled with `pnpm --filter
@app/web dev` and in builds with `ORCH_WEB_DEV_ROUTES=1` (used by the
screenshot harness). In a regular production build they return 404 and
their gallery code is excluded.

## Screenshots

`scripts/screenshots.mjs` takes the screenshots attached to web pull requests.
It builds the app with the dev routes into a temporary directory, serves it
with `vite preview` on a free port, and opens each discovered shot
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

A feature's `shots.ts` exports one or more groups with numeric capture order.
A shot can set `viewports`, `fullPage`, `authenticated: false`, a readiness
selector (`waitFor`), `storage` entries, and the interactions `clicks`, `fills`,
and `hover`. See [Adding a feature](#adding-a-feature) for the registration
example.

**Publish** in a pull request description:

```bash
/tmp/orch-run/publish-screenshots.sh <pr-number> /tmp/orch-run/shots/my-pr
```

It pushes the PNGs to the `pr-screenshots` branch and prints Markdown image
links to paste.
