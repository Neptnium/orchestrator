# @app/web

React single-page app, installable as a PWA: login, session list, live
session view. Built with Vite, React 19, TanStack Router (code-based route
tree, no codegen), TanStack Query and Tailwind 4. The built output
(`apps/web/dist`) is served by `@app/server` at `/`, with an SPA fallback to
`index.html`.

## Structure

```
index.html                  HTML shell (name filled in at build time)
vite.config.ts              plugins, @app/protocol alias, /api proxy
vitest.config.ts            unit tests (node environment)
vite-plugins/web-manifest.ts  generates manifest.webmanifest from APP_DISPLAY_NAME / APP_SLUG
scripts/generate-icons.mjs  writes public/icons/*.png (zlib only, no dependency)
public/icons/               PWA icons (192, 512, maskable 512, apple-touch, favicon)
test/fixtures.ts            protocol-valid event builder for tests
src/
  main.tsx                  React root, providers
  router.ts                 route tree, router, query client (global 401 handling)
  routes/                   root (errors, 404), login, authed layout, session list, session view
  components/               Button, TextField, StatusBadge, Disclosure, CreateSessionForm,
                            SessionHeader, Composer, timeline/* (item views, tool and permission cards)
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
