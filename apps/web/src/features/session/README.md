# Sessions

The session feature owns the home and session routes and the sidebar session
list. Its New session controls open the project-less prompt page at `/chat/new`.
Project boards open the projects feature's New task dialog.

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

- The page provides its events to the side panel (`SessionEventsContext`,
  `lib/session-events-context.ts`), and the stream hook publishes the
  `pull-request` and `reviews` frames (`lib/session-frame-signal.ts`).

See [timeline](timeline/README.md), [composer](composer/README.md),
[Info](panels/info/README.md) and [Files](panels/files/README.md) for the
session views.
