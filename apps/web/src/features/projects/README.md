# Projects

## Sidebar, pages and dialogs

- The sidebar has two groups (`features/projects`): "Sessions", the sessions
  of no project, and "Projects", each active project with its sessions
  nested under it. A shortcut in each header opens its archive.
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
  The personal archive is at `/archived` and each project menu opens
  `/projects/:projectId/archived`. Both query their own scope and refresh
  when that scope reports an archive change. The Projects header opens
  `/projects/archived`, where archived projects can be unarchived.
- "New project" and a project's New task dialog are mounted once in the
  signed-in layout
  (`project-dialogs.tsx`, contributed by `register.ts`) and opened with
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
