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
scripts/shots.ts            the shots it takes: name, route, viewports, mockup, storage, clicks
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
    registry.ts             THE registration file: pages, sidebar, top bar, side panel tabs
    shell-route.tsx         pathless layout route of signed-in pages (login check, AppShell,
                            the one "New task" dialog every `+` opens)
  routes/                   app-level routes: root (V2 page root, 404, errors), dev-ui (/dev/ui)
  shell/                    the screen shell (see "Layout"); imports no feature
  features/
    auth/                   api.ts, queries.ts, login page and route, login guard, sidebar account footer
    session/                api.ts, queries.ts, home and session pages and routes, sidebar list,
                            "New task" dialog, Stop/Delete, info/ (Info tab),
                            timeline/ (the fold and the chat blocks, see "How the session page works"),
                            composer/ (composer, model picker, approval menu, queue, attachments;
                            its own api.ts; the /dev/composer sheet),
                            panels/files/ (Files tab: workspace tree, filter, preview, git footer)
    projects/               api.ts, queries.ts, the project stream (project-stream.ts: pure fold;
                            project-stream-hub.ts: one connection per scope; use-project-stream.ts:
                            useProjectStream, useProjectBoard), the sidebar's Sessions and Projects
                            groups (rows, hover card, pin/archive), project and archived pages,
                            "New project" and "+ Task" dialogs, paths.ts (board/orchestrator paths)
    board/                  the project board (/projects/$projectId/board), from the project stream
                            (the polled session list while it is down): columns, cards, search,
                            phone stage tabs; pure parts unit tested
                            (board-state: labels, hues, glyphs; board-filter; board-moves)
  ui/                       V2 design system: theme.css (tokens), fonts.css, one primitive per file
  dev/ui-gallery/           the /dev/ui gallery (every primitive in every state)
  lib/                      shared, feature-agnostic code:
    http.ts                 fetch wrapper: cookie, JSON content type, ApiRequestError
    event-log.ts            merge events by seq (dedupe, order)
    use-session-stream.ts   EventSource hook (replay + live + resume); the caller handles status frames
    session-event-signal.ts the batches the stream receives, for views that react to them (Files refresh)
    use-stick-to-bottom.ts  keeps a scroll container at the bottom when the user is there,
                            tells when content arrived out of view ("Jump to latest")
    use-now.ts              one shared clock for relative times ("5m", "Thinking · 12s")
    format.ts, status.ts    display helpers (V2 status labels and hues)
```

A feature folder owns its REST calls (`api.ts`), query keys and options
(`queries.ts`), pages, routes and components. Features may use `auth`'s query
keys (the session stream re-checks the login); otherwise they do not import
each other. `src/lib` never imports a feature.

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

`src/app/registry.ts` is the one place features plug in. To add something,
write it in its feature folder, then add one line there:

| To add                                         | Add to            | Shape (`src/shell/extensions.ts`)                      |
| ---------------------------------------------- | ----------------- | ------------------------------------------------------ |
| a signed-in page                               | `shellRoutes`     | a route with `getParentRoute: () => shellRoute`        |
| a public page                                  | `publicRoutes`    | a route with `getParentRoute: () => rootRoute`         |
| a sidebar link (Board, Automations, Artifacts) | `navItems`        | `{ id, label, icon, link: linkOptions({ to }) }`       |
| a sidebar block (Projects)                     | `sidebarSections` | `{ id, Component }`, usually a `SidebarGroup`          |
| a sidebar footer entry (settings, phone)       | `sidebarFooter`   | `{ id, Component }`                                    |
| a top-bar control (notifications, run, editor) | `topBarActions`   | `{ id, Component }`, gets `{ page, compact }`          |
| a side panel tab (Files, Review, Browser)      | `sidePanelTabs`   | `{ id, label, icon, Component }`, gets `{ sessionId }` |

The shell renders only what is registered, so nothing it shows is a dead
link. A top-bar action receives the page it is drawn for (`{ kind: 'page' }`,
`{ kind: 'project', projectId }` on a project's pages, or
`{ kind: 'session', sessionId }`) and returns nothing where it does not
apply. Each side panel tab gets a switch in the desktop top bar and a tab in
the phone sheet. A tab may also give `useBadge` (a hook: the switch's count
badge, "Files, 2 changed"), `Toolbar` (its controls, in the top bar after the
switches while the panel is beside the chat, above the content in the sheet)
and `fill: true` (the view fills the column edge to edge and scrolls by
itself). `src/shell/shell.test.tsx` registers one of each.

Every `+` / "+ Task" opens the same "New task" dialog, mounted once by the
signed-in layout route (`app/shell-route.tsx`), so a creation in progress
survives a layout change that removes the button that opened it (the phone
drawer), and no second form can be opened meanwhile.

## How the sidebar follows projects

- The sidebar has two groups (`features/projects`): "Sessions", the sessions
  of no project plus the "Archived sessions" entry, and "Projects", each
  project that is not archived with its sessions nested under it.
- A tab holds at most one SSE connection (browsers allow six per origin over
  HTTP/1.1, and API requests queue behind open streams): the sidebar opens
  no stream of its own. On a project's pages (its sessions, its board) it
  follows the project stream the page holds (`GET /api/projects/:scope/stream`,
  docs/protocol.md "Project stream"); every other list is polled every 5 s
  while shown (the project list every 30 s). One `ProjectStreamHub` per query
  client keeps one `EventSource` per scope, shared by every subscriber: it
  folds the frames (`project-stream.ts`), reconnects with backoff (1 s
  doubling to 30 s, ±20%), keeps the last data meanwhile, re-checks the login
  after an error (fetching `/api/auth/me`, observed or not), writes the
  project of each frame into the project queries (which keep the newer copy
  by `updatedAt`, so a late fetch cannot undo a streamed change), and closes
  1 s after the last subscriber leaves.
- A row shows the board state of a worker on the board (pink spinner while
  fixing CI, orange circle awaiting review, green check once ready) and the
  activity otherwise (`session-state.ts`). Pinned sessions come first, then
  newest first; six rows and the open session show until "Show more".
- Pin, archive and unarchive answers are applied to the stream and the polled
  lists at once (`use-session-update.ts`), unless the stream already sent
  something newer for that session (`isStaleAnswer`: another client archived
  it meanwhile), or a snapshot newer than the request left the session out
  (`hub.mark()` when the request starts); the stream's own frame follows.
  Archived sessions are listed at `/archived`.
- "New project" and a project's "+ Task" are mounted once next to "New task"
  (`project-dialogs.tsx`, in `app/shell-route.tsx`) and opened with
  `openCreateProject()` and `openProjectTask(projectId)`, so a creation
  outlives the row or button that opened it; neither closes while its
  request runs.
- A server without the projects API (`GET /api/projects` answers 404) gets
  the session feature's list in the "Sessions" group, as before projects
  (every session, delete on ended ones; `app/sessions-section.tsx`): no
  Projects group, no "Archived sessions", no pin or archive. Lists keep only
  what they asked for (the scope's sessions, archived ones), since such a
  server ignores the `projectId` and `archived` filters.
- `/projects/:projectId` opens the board when a route is registered at
  `/projects/$projectId/board` (`paths.ts`), and lists the project's
  sessions otherwise. The orchestrator button of a project row appears once
  `/projects/$projectId/orchestrator` exists.

## How the session page works

- `useLiveSession` (features/session) runs the session query and one
  `EventSource('/api/sessions/:id/stream')` through `useSessionStream`. The
  stream replays every event, then follows live. The browser resends
  `Last-Event-ID` when it reconnects by itself; if it gives up (non-200
  answer), the app re-checks the login (its own `GET /api/auth/me`, so a 401
  opens the login page even with the sidebar hidden) and opens a new stream
  after 3 s with `?after=<last seq>`. The stream is closed on unmount and
  after a terminal event.
- `session-event` frames are validated with the protocol schema and merged by
  seq (duplicates dropped, order kept). `status` frames replace the session's
  query data and its entry in the sidebar list.
- The timeline is a pure, incremental fold of the event list
  (`features/session/timeline/fold.ts`, docs/protocol.md "Rich timeline"):
  new events are folded onto the previous result and only the items they
  change are replaced, so the memoized rows (`TimelineRow`) of a long session
  are not redrawn on every delta. A log without rich-timeline data folds as
  before the rich timeline (one line per tool call, a "Worked for" line after
  each turn). A rich log groups the consecutive tool calls of a turn ("Ran 3
  tool calls"), heads each completed turn with "Worked for 52s", which folds
  its steps (calls, reasoning, intermediate messages) and leaves its plan,
  errors, last message and files changed visible, and adds the plan card and
  the files changed card.
- The chat blocks (`features/session/timeline`): user bubble with a copy
  button, agent text (paragraphs, inline code and file chips, fenced code; no
  other Markdown), collapsed tool lines labelled from the tool kind, command
  and paths ("Ran sp", "Wrote r5.md +11") that expand to the command block
  (long output cut to 12 lines, the link to a truncated output's full text,
  exit code and duration), permission card, plan card, files changed card
  (its "Review" link appears only when a side panel tab `review` is
  registered), notes, error and terminal rows, and the thinking indicator
  while a turn runs. Above the composer: the running background tasks
  (`TaskStrip`) and "Jump to latest" when content arrived while the user
  reads above.
- The composer (`features/session/composer`, SPEC.md "Composer") sends with
  Enter (a new line with Shift+Enter, or Enter on touch screens). While a turn
  runs a message is queued: prompts waiting for their turn are listed above
  the composer (a strip capped at a quarter of the viewport), from the events
  (`queuedPrompts`, so they survive a reload), each with a cancel button
  (`DELETE /prompts/:commandId`) once the runner has echoed it, and left out
  of the conversation until their turn starts (for good when cancelled or
  dropped by a crash);
  with an empty box the round button stops the turn. The model pill opens
  the agent / model / effort picker, fed by `GET /api/drivers` and the
  session's own `agent.models` (no model name is written in the app; the
  driver of a running session is fixed); it and the approval menu change the
  session through `POST /api/sessions/:id/config` (one request at a time, in
  the order chosen), shown at once (with a spinner) until
  `session.configured` arrives; meanwhile new prompts wait,
  so no turn starts under the approval mode being replaced. Files are
  attached with `+`, paste or drop, uploaded with progress
  (`POST /api/attachments`, 10 files of 25 MiB at most) and sent as
  `attachmentIds`; text and files added while a prompt is on its way stay
  for the next message. The "New task" dialog uses the same picker and
  approval menu.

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

### Gallery (`/dev/ui`)

Every primitive in every state. The top half mirrors
`preview/V2Foundations.html`; the bottom half shows each component's states,
with live menus, popover, modal, tooltip and hover card to try the keyboard.
`/dev/composer` (features/session/composer/dev) does the same for the
composer: each state of `preview/V2Composer.html`, laid out like it, drawn
by the real components (model lists from `GET /api/drivers`). Both are
compiled in only when `__ORCH_DEV_ROUTES__` is true: always with
`pnpm --filter @app/web dev`, and in a production build only with
`ORCH_WEB_DEV_ROUTES=1` (the screenshot harness sets it; never deploy such a
build). Otherwise they are 404s and their code is not in the bundle.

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
`waitFor` for a selector, `storage` for `localStorage` entries set before
load such as `{ 'shell.sidebarOpen': 'false' }`, `clicks`, selectors
clicked before the shot to open a dialog, the drawer or the panel sheet,
`fills`, `[selector, text]` pairs typed after the clicks (a search), and
`hover`, a selector hovered last, for a row's hover state and hover card).
If the screen needs data the fixtures do not have yet, add it to
`test/fixtures/v2` through the protocol schemas (`parse`, so defaults apply)
and extend `fixtures.test.ts`, which validates every fixture and mock answer
against the protocol schemas. The fixtures already have the `cctf-2`
project, its board (`buildBoard`), SPEC's workers with pull requests and
activity, the drivers' models, a finished turn (star-trails), rich-timeline
turns (`timeline.ts`: santa-badge working with a plan, grouped calls and a
background task; christmas-bauble finished with its files changed) and the
create and delete session routes.

**Publish** in a pull request description:

```bash
/tmp/orch-run/publish-screenshots.sh <pr-number> /tmp/orch-run/shots/my-pr
```

It pushes the PNGs to the `pr-screenshots` branch and prints Markdown image
links to paste.
