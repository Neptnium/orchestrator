# Decisions: Unattended run, part 2

[Decision log index](../../DECISIONS.md)

### 2026-12-12 08:26 CET — PR #25 (V2 composer): worker decisions

1. **2026-12-12 00:58 CET, where queued prompts show.** Context: the protocol's
   queue comes from the events, so a queued prompt is also a `user.message` the
   shell's timeline draws as a bubble at once; the shell drew sent prompts as
   dashed bubbles until echoed. Options: keep bubbles in the conversation; list
   them above the composer and in the conversation; list them above the composer
   only. Choice: above the composer only (event-queued, then sent-not-echoed),
   filtered out of the conversation in `SessionPage` until their turn starts.
   Reason: one place per prompt, with its cancel button, in run order. Revert:
   drop the `conversation` filter in `SessionPage` and pass the sent prompts
   back to `ChatTimeline`.
2. **2026-12-12 00:59 CET, queue strip look.** Context: SPEC and the mockups
   name the queue placeholder but draw no queue list. Options: a new card; the
   chat's dashed bubble; SPEC's "Background task strip". Choice: the background
   task strip (attached to the composer's top edge), with its `#1b1c20` fill as
   an arbitrary value (it is not a token; same for the project strip's
   `#191a1e`). Reason: nearest existing component, designed for that position.
   Revert: restyle `QueueStrip.tsx`.
3. **2026-12-12 01:00 CET, which settings to show.** Context: the snapshot
   (`SessionDetail.model/effort/approvalMode`) and the events
   (`session.created`, `session.configured`) can disagree while a change
   travels. Options: snapshot only; events only; events over the snapshot plus
   an optimistic change. Choice: fold the events over the snapshot, and show a
   sent change at once until the `session.configured` naming its command
   arrives; a refused request puts the setting back with an error. Reason: the
   events are what the runner applied; the user sees the choice immediately.
   Revert: `useSessionSettings` returning `settingsOfSession(session)`.
4. **2026-12-12 01:01 CET, model list source and the default.** Context:
   "Default" is `null`, and SPEC's picker has no Default row. Options: add a
   Default row; select the model the default resolves to. Choice: the session's
   `agent.models` report wins, then the catalog's list, else "not known yet"; a
   `null` model selects the row of `currentModelId` (else `isDefault`), and
   choosing that row keeps `null`. Reason: matches the mockup's four rows
   without losing "default". Revert: `resolveModel` / `isSelectedModel` in
   `catalog.ts`.
5. **2026-12-12 01:02 CET, agent tiles.** Context: the driver cannot change on a
   running session; the dialog needs an agent choice. Options: tiles only
   preview another agent's models; tiles choose the agent. Choice: in a session
   the other tiles are disabled (focusable, reason in the tooltip); in the New
   task dialog a tile chooses the agent with its default model and effort and
   keeps the picker open. The "Agent settings" button is left out (no page to
   open). Revert: `AgentTile` / `onShow` in `ModelPicker.tsx`.
6. **2026-12-12 01:03 CET, effort on a model change.** Options: keep the effort;
   reset it to default; reset only when the new model does not accept it.
   Choice: the last (`effortFor`). Reason: never send an effort the model
   refuses, never lose a valid one. Revert: `choose` in `ModelPicker.tsx`.
7. **2026-12-12 01:03 CET, approval on phones.** Context: V2MobileSession.html's
   bar has no approval control. Options: drop it on phones; put it in the
   picker; an icon button. Choice: a 44px shield icon button with the same menu.
   Reason: keeps the feature with the mockup's bar layout. Revert: the `mobile:`
   classes of `ApprovalMenu.tsx`.
8. **2026-12-12 01:04 CET, uploads.** Options: `fetch` at send time;
   `XMLHttpRequest` as soon as a file is added. Choice: upload on add with
   `XMLHttpRequest` (the only browser API with upload progress); Send waits for
   every file; the text stays required (protocol). Sizes use binary units like
   the protocol's limit ("25 MiB"). Revert: `uploadAttachment` in
   `composer/api.ts`, `useAttachmentDrafts`.
9. **2026-12-12 01:05 CET, stop button name.** Choice: `aria-label="Stop"`
   (SPEC) instead of the shell's "Stop turn"; Stop only with an empty box and no
   files, otherwise the button queues. Revert: `Composer.tsx` and the session
   page test.
10. **2026-12-12 01:14 CET, screenshot sheet.** Context: uploads in progress,
    failed uploads and refused changes cannot be reached by the harness's
    clicks. Options: extend the harness with file uploads and failing routes; a
    dev-only sheet. Choice: `/dev/composer`, compiled only with the dev routes,
    laid out like V2Composer.html, plus real session pages for the reachable
    states. Reason: closest side-by-side comparison, no harness change. Revert:
    delete `composer/dev*` and its `publicRoutes` entry.
11. **2026-12-12 01:16 CET, picker anchoring.** Context: the shared anchoring
    places a popover at its trigger (the pill, 50px from the composer's edge),
    and only above or below. Choice: the picker anchors to the composer's left
    cluster found from the DOM (`data-picker-anchor`; a ref on an ancestor is
    not attached yet when a picker opened on first render is placed); the effort
    submenu has its own small placement beside the picker
    (`beside-position.ts`). Revert: `anchorRef` in `ModelPicker.tsx`,
    `useBesidePosition`.
12. **2026-12-12 01:20 CET, stacking base.** Context: #20 received review fixes
    (`0bcedcc`) before this branch was pushed. Choice: rebased onto `0bcedcc`
    before the first push (conflicts in the New task dialog and `SessionPage`
    resolved: the dialog owns its mutation, the layout owns the sheet state),
    then at 01:27 onto `main` after #20 merged
    (`git rebase --onto origin/main 0bcedcc`; one import conflict in
    `app/registry.ts`, where `shellOverlays` is gone).

13. **2026-12-12 01:36 CET, prompts during a settings change (review
    r4895705207).** Context: switching to a stricter approval mode and sending
    at once could let the prompt reach the runner before the configure command,
    so its turn ran under the old mode. Options: wait for the `/config` 202;
    wait for the matching `session.configured`; block only for approval changes.
    Choice: Send and Enter wait until the `session.configured` naming the change
    arrives, or the change fails, for every setting (a model change likewise
    applies from the next turn). The approval trigger and the model pill show a
    spinner and are named "…, applying" meanwhile. Reason: only the runner's
    event proves the mode is in effect. Revert: drop `!settings.applying` from
    `canSubmit` in `SessionComposer.tsx`.

14. **2026-12-12 01:52 CET, what a send clears (review r4895705212).** Options:
    lock attachments while a prompt is on its way; release only what it carried.
    Choice: the send remembers the keys of its files and the text it was sent
    with; on success it releases those files and clears the box only if the text
    is unchanged. Reason: nothing typed or attached meanwhile is lost, and
    nothing is locked. Revert: `release` back to a full clear in
    `SessionComposer.tsx`.
15. **2026-12-12 01:52 CET, cancelling a prompt not echoed yet (review
    r4895705217).** Choice: such a row reads "Sending…" with its cancel button
    disabled until the `user.message` arrives (the server finds the prompt only
    then and answers 409 before). Revert: `sending` in `QueueStrip.tsx`.
16. **2026-12-12 01:52 CET, cancelled prompts in the conversation (review
    r4895705223).** Options: hide them; show them with a cancelled state.
    Choice: hide them (with the queued ones) in `SessionPage`; a cancelled state
    is the timeline owner's to draw from `prompt.cancelled`. Revert: drop the
    `prompt.cancelled` loop in `SessionPage.tsx`.
17. **2026-12-12 01:52 CET, queue height (review r4895705228).** Choice: the
    list scrolls on its own, capped at 25% of the dynamic viewport height, so
    the composer and Stop stay visible on short screens. Revert: the `max-h` /
    `overflow` classes of `QueueStrip.tsx`.

18. **2026-12-12 02:02 CET, order of settings changes (review r4895793000).**
    Options: block a second change to a setting until the first settles; send
    changes one at a time in the order chosen. Choice: one request at a time,
    the next sent once the previous settled (accepted or failed); the display
    still shows every choice at once. Reason: the server and the runner then see
    the commands in the user's order, and the user is never blocked. Revert:
    `sendNext` in `use-session-settings.ts`.
19. **2026-12-12 02:02 CET, Dismiss (review r4895793004).** Choice: Dismiss
    resets only requests in error; one in flight stays tracked. Revert: the
    `isError` checks in `SessionComposer.tsx` and `dismissError`.
20. **2026-12-12 02:02 CET, prompts dropped by a detach or a terminal event
    (review r4895793008).** Choice: `unstartedPrompts` keeps every prompt whose
    turn never started (queued, cancelled, dropped) out of the conversation.
    Revert: `SessionPage` back to `queuedPrompts` plus `prompt.cancelled`.

21. **2026-12-12 02:15 CET, alignment with the merged routes (#15).** Context:
    comparing the API module with the merged controllers. Choices: uploads send
    a `Content-Type` that passes `MediaTypeSchema` (else
    `application/octet-stream`, instead of a 415) and a name that passes
    `AttachmentRefSchema` (control and path characters removed, never empty, at
    most 255 characters with the extension kept, instead of a 400); the model
    and approval pickers wait for the agent to start ("Available once the agent
    has started."), since `/config` answers 409 until the runner announced its
    capabilities; the mock's 409 message is the server's. Revert:
    `uploadMediaType` / `uploadFileName` in `api.ts`, `configurable` in
    `SessionComposer.tsx`.

22. **2026-12-12 08:02 CET, a refused change followed by a queued one (review
    r4897423072).** Choice: the settings hook records each failure itself in
    `onError` (the next queued request replaced React Query's error), and keeps
    the notice until dismissed or until the same settings are changed
    successfully. Revert: `failure` in `use-session-settings.ts`.
23. **2026-12-12 08:08 CET, reason of a refused cancel (review r4897423076).**
    Options: show the server's message; infer "already started" from the 409.
    Choice: "already started" only when the events show the prompt's turn
    started (`promptStarted`), the server's message otherwise. Reason: a 409
    also means a runner without the feature or a session that takes no input.
    Revert: the `cancelPrompt.error` line of `SessionComposer.tsx`.

### 2026-12-12 08:37 CET — PR #26 (projects sidebar): worker decisions

1. **2026-12-12 00:55 CET (superseded by 21): which project streams the sidebar
   opens.** Context: the sidebar shows every project's sessions live, and each
   project stream holds a connection (HTTP/1.1 allows six per origin). Options:
   (a) a stream per expanded project; (b) the selected project and `none`
   streamed, the others polled; (c) one poll of every session. Choice: (b), as
   docs/protocol.md says ("the sidebar opens the stream of the selected project
   and of `none` only"); the other expanded projects poll
   `GET /api/sessions?projectId=` every 5 s (the interval of the old session
   list), collapsed ones nothing. Revert: pass `live` true for every project in
   `ProjectItem` (`useScopeSessions`).
2. **2026-12-12 00:55 CET: one connection per scope, per query client.**
   Options: a module-level store; a React context provider; a hub per
   `QueryClient` (WeakMap). Choice: the per-client hub: no new provider in
   `main.tsx`, each test's client gets its own connections, and it reaches the
   auth query to re-check the login. Revert: replace `projectStreamHub()` with a
   module singleton.
3. **2026-12-12 00:55 CET: reconnection.** Options: let the browser retry (fixed
   ~3 s, forever, and a 401 closes it for good); close on every error and
   reconnect with backoff. Choice: close and back off (1 s doubling to 30 s,
   ±20% jitter, reset by a snapshot), re-check the login after each error (a 401
   sends the app to the login page, which unmounts every subscriber and so stops
   the retries), keep the last data meanwhile, and drop a scope whose last
   subscriber left instead of reconnecting. Revert:
   `DEFAULT_PROJECT_STREAM_BACKOFF`, or remove the `source.close()` in the error
   handler.
4. **2026-12-12 00:55 CET: mutation answers before the stream.** Choice: pin,
   archive, unarchive and create answers update the stream state and the polled
   lists at once; the archived count is left to the stream's next frame (at most
   1 s later), since the client cannot tell a new session from a restored one.
   Revert: drop `hub.applySession` in `use-session-update.ts` and wait for the
   frame.
5. **2026-12-12 01:00 CET (the lookup is gone with 21; URLs unchanged): the
   project of a session page.** Context: session URLs carry no project, but the
   sidebar must select (and stream) the open session's project. Options: nested
   URLs `/projects/:p/sessions/:s`; searching the loaded lists; reading the
   session once. Choice: session URLs stay `/sessions/:id` (the old URLs keep
   working, nothing to redirect) and the sidebar reads the session's `projectId`
   once (`GET /api/sessions/:id`, cached for good: it never changes). Revert:
   `sessionProjectQuery` in `use-sidebar.ts`.
6. **2026-12-12 01:00 CET: what a row's icon shows.** Choice: the board state
   for a worker on the board, the activity otherwise (docs/protocol.md
   "Activity"; the preview's pink "Fixing CI" spinner and orange "Awaiting
   review" circle confirm it). Hues from `BOARD_STATE_INFO` tones. Revert:
   `sessionDisplayState` returning the activity only.
7. **2026-12-12 01:00 CET: row order and length.** Choice: pinned first (most
   recently pinned on top), then newest first by creation (the API's order; rows
   do not jump while sessions work); six rows plus the open session, then "Show
   N more" / "Show less", remembered per list in
   `shell.sessions.<scope>.showAll` (the preview draws six rows and "Show
   less"). Revert: `sidebarOrder`, `SESSION_ROWS_SHOWN`.
8. **2026-12-12 01:05 CET: pages of other features.** Context: the board (B3)
   and the orchestrator chat are other PRs. Options: a new registry extension
   point for project views; agreed paths checked at run time. Choice: `paths.ts`
   names `/projects/$projectId/board` and `/projects/$projectId/orchestrator`;
   `useRouteExists` reads `router.routesByPath`, so `/projects/:id` redirects to
   the board and the orchestrator button appears as soon as those routes are
   registered, with no change here. Revert: replace `useRouteExists` with static
   links once both exist.
9. **2026-12-12 01:05 CET: `TopBarPage` kind `project`.** Context: on a
   project's pages "+ Task" must start a worker in that project; the session
   feature's `NewTaskAction` opens the project-less dialog and cannot import
   this feature's. Choice: the smallest extension:
   `{ kind: 'project', projectId }`; `NewTaskAction` keeps rendering for `page`
   only, and a second registered action (`ProjectTaskAction`) renders for
   `project`. Revert: remove the kind and the action.
10. **2026-12-12 01:05 CET: hover card placement.** The preview opens it to the
    right of the row; the anchored-position helper only placed above or below
    (which would cover the next rows). Choice: add `right-start` (flips left
    when the right has no room, clamped vertically) with unit tests. Revert:
    `placement="bottom-start"` in `SessionRow`.
11. **2026-12-12 01:05 CET: the "Sessions" group.** Choice: this feature lists
    the project-less sessions (same rows as projects, live over `none`) and
    keeps the session feature's `+` and "New task" dialog, composed in
    `app/sessions-section.tsx` (features do not import each other);
    `features/session/SessionsSection.tsx` is removed (`SessionList` stays for
    the phone home page). Revert: register the session feature's section again
    and filter its list.
12. **2026-12-12 01:05 CET: "Archived sessions".** Choice: one entry, in the
    "Sessions" group as in the preview, counting every archived session
    (`GET /api/sessions?archived=true`; refreshed when a stream's archived count
    changes, after archive and unarchive, every 30 s and on focus); `/archived`
    lists them with "Unarchive" and also lists archived projects with "Restore",
    so "Archive project" can be undone. Revert: per-project counts from the
    streams.
13. **2026-12-12 01:10 CET: row actions on phones.** Choice: a 40px actions menu
    (Pin/Unpin, Archive) instead of the two hover buttons: touch screens have no
    hover, and two 40px buttons left titles about ten characters. Revert: the
    `isMobile` branch in `SessionRow`.
14. **2026-12-12 01:10 CET: "+ Task" fields.** Choice: one field, the task (it
    becomes `title`; `name`, the short slug the branch comes from, is
    `sessionSlug(title)`), with the branch it will get as hint, and the agent
    menu of the project-less dialog (same default, `fake`); repeated here
    because features do not import each other (follow-up below). Revert:
    `NewTaskForm`.
15. **2026-12-12 01:10 CET: project avatar as the disclosure.** The preview
    replaces the avatar with a chevron when collapsed; the avatar is the
    collapse button (chevron on hover and focus), the name is a separate link to
    the project (two controls, each with its own name). Revert: `ProjectItem`.
16. **2026-12-12 01:10 CET: archived fixture.** SPEC's table has no archived
    session; the preview counts one. Choice: one finished cctf-2 worker,
    `Crypto easy : papier cadeau XOR (gift-wrap)`, archived 45 minutes before
    "now", in a separate `archivedWorkers` list so SPEC's table and the board
    fixtures stay as they are. Revert: remove `archivedWorkers`.
17. **2026-12-12 01:23 CET: a task dialog for the board.** The board worker
    asked for a dialog taking `{ open, onClose, projectId }`:
    `ProjectTaskDialog` takes the project from its stream when it is followed,
    else from `GET /api/projects/:id`. Revert: remove it (the top bar would use
    `NewTaskModal` again).
18. **2026-12-12 01:30 CET: after rebasing on the merged shell.** Its review
    mounted the "New task" dialog once (a creation must outlive its trigger),
    made dialogs undismissable while their request runs, and fetched
    `/api/auth/me` on a stream closure. Choice: the same for this feature: the
    two project dialogs are mounted once in `app/shell-route.tsx` through a
    small store, hold their mutation (`dismissible={!mutation.isPending}`,
    Cancel disabled), and the project stream's error handler fetches the login
    instead of invalidating it. Revert: render the dialogs from their triggers
    again (`ProjectItem`, `ProjectsSection`, `ProjectTaskButton`).
19. **2026-12-12 01:38 CET: a server without the projects API (review).**
    Context: on `main` before #18, `GET /api/sessions` ignores `archived=true`
    (ordinary sessions listed as archived) and the project routes and session
    `PATCH` answer 404. Options: rebase onto #18; gate the UI on the server.
    Choice: gate at run time, so the merge order does not matter:
    `useProjectsApi()` (404 on `GET /api/projects`) leaves out the Projects
    group, "Archived sessions", pin and archive and the `none` stream; the lists
    keep only what they asked for (archived ones, the scope's own). Revert: drop
    `useProjectsApi` and the two filters in `queries.ts`.
20. **2026-12-12 01:36 CET: tests and the board route.** The board feature
    registers `/projects/$projectId/board`, to which `/projects/:id` then
    redirects; the sidebar tests leave that route out and the route tests
    replace it with their stand-in, so they pass with and without the board.
    Revert: the `isBoardRoute` filters in the two test files.
21. **2026-12-12 01:44 CET: one SSE connection per tab (review, P1).** Context:
    with decision 1 a session page held its session stream, its project's stream
    and `none`'s; two tabs filled the six HTTP/1.1 connections of the origin and
    queued API requests (Send, Stop, Log out). Options: poll the sidebar while a
    session stream is open; share streams across tabs (BroadcastChannel leader);
    keep decision 1. Choice: the sidebar opens no stream of its own; it follows
    the stream a project page or the board already holds (the hub shares the
    connection), and polls the rest (sessions 5 s, projects 30 s). Cost:
    project-less sessions and other projects update within 5 s instead of 1 s.
    Revert: `live` from the open session's project again
    (`useSidebarSelection`), and `useScopeSessions(NO_PROJECT, true)`.
22. **2026-12-12 01:44 CET: stale mutation answers (review, P2).** Choice: the
    hub keeps the `updatedAt` of the sessions its stream archived (`Infinity`
    once deleted) and drops answers older than the held row or that record
    (`isStaleAnswer`). Revert: the check in `ProjectStreamHub.applySession`.
23. **2026-12-12 01:44 CET: one copy of a project (review, P2).** Choice:
    snapshots and `project` frames write the project into the detail query and
    the list query. Revert: the hub's `onProject` option.
24. **2026-12-12 08:00 CET: rows a newer snapshot left out (review, P2).**
    Context: a pin answer delayed across a reconnection could re-add a session
    the new snapshot left out (archived meanwhile), with no version to compare.
    Choice: the hub counts snapshots (`mark()`); a mutation notes it when its
    request starts, and an answer that would add a row a newer snapshot of its
    scope left out is left to the stream. Revert: the `since` check in
    `ProjectStreamHub.applySession`.
25. **2026-12-12 08:06 CET: newer project copy wins (review, P2).** A project
    fetch answering after a streamed archive restored the old record. Choice:
    the detail and list queries keep the newer copy by `updatedAt` (custom
    structural sharing, for fetches and stream writes alike). Revert: remove
    `structuralSharing` from `projectQuery` and `projectsQuery`.
26. **2026-12-12 08:06 CET: legacy sidebar (review, P2).** On a server without
    the projects API the "Sessions" group renders the session feature's
    `SessionList` (with delete on ended sessions), from
    `app/sessions-section.tsx`. Revert: always render the projects feature's
    group.
27. **2026-12-12 08:30 CET: the project page reads the reconciled copy (review,
    P2).** After "Restore project" during a stream reconnection the page kept
    the archived snapshot. Choice: it reads the detail query (newer copy by
    `updatedAt` of frames and answers) and falls back to the stream's copy;
    `ArchivedBanner` is exported from its own file for the board. Revert:
    `stream?.data?.project ?? query.data` in `ProjectPage`.

### 2026-12-12 08:45 CET — PR #33 (project board): worker decisions

All on 2026-12-12 (Europe/Paris).

1. **00:55 · Where the board's data comes from** (revised 08:25 after review).
   Context: the board must be live; the projects feature exposes
   `useProjectBoard` (the project stream, built with `buildBoard`), the scope's
   polled session list (`scopeSessionsQuery`) and the project query; the server
   also has `GET /api/projects/:id/board`. Options: REST board as initial data
   on every visit; stream only; stream, with a fallback when it fails before its
   first snapshot. Choice: the stream, and while it is down `buildBoard` over
   the polled session list; a missing project is told by `projectQuery`'s 404.
   Reason: no extra request in the normal case (the top bar's "+ Task" already
   reads `projectQuery`), and stream-only would spin forever on a wrong id. The
   first version used the REST board as the fallback, but nothing refreshed it:
   the review found that archiving from the sidebar left the card stale. The
   polled list is refreshed every few seconds and updated in place by pin and
   archive, so the board and the sidebar agree. Revert: replace the
   `scopeSessionsQuery` fallback in `BoardPage.tsx` with a board query.
2. **01:00 · Branch shown on cards.** Context: the DTO carries
   `ao/elf-run/root`; the mockups and SPEC's table show `elf-run`. Options: full
   branch; short slug. Choice: short slug when the branch is
   `<project prefix>/<slug>/root`, otherwise the full branch; the full branch is
   the tooltip, and search matches the full branch. Reason: matches the mockups
   without hiding the real name. Revert: render `card.branch` in `BoardCard.tsx`
   (drop `shortBranchName`).
3. **01:00 · "+ Task" in empty columns.** Context: V2BoardCards.html draws "+
   Task" in an empty "In review" column. Options: every empty column; Building
   only; none. Choice: Building only (and only for a loaded, unarchived
   project). Reason: new tasks always start in Building, so the button elsewhere
   suggests a task could start in review, and an empty project would show four
   identical buttons. Revert: `newTask={!searching}` in `BoardColumn.tsx`.
4. **01:05 · Search on phones.** Context: V2MobileBoard.html has no search
   field. Options: add a field the mockup lacks; follow the mockup. Choice:
   follow the mockup; the filter does not apply on phones (so a query typed on
   desktop does not hide cards behind a field that is not there). Reason: the
   brief says to follow the mobile mockup. Revert: render `BoardSearch` on
   phones and drop `activeQuery` in `BoardPage.tsx`. Listed under follow-ups.
5. **01:05 · Search semantics.** Options: substring of the whole query; every
   word must match. Choice: every word, in title, branch or `#<number>`,
   ignoring case and accents (`foldSearchText`). Reason: "iot multi" and "noel"
   should work on French titles. Revert: `board-filter.ts`.
6. **01:10 · Keyboard model.** Options: roving tabindex grid (one tab stop);
   every card a link in Tab order plus arrow keys. Choice: the latter (Up/Down
   within a column, Left/Right to the nearest column with cards, Home/End).
   Reason: cards are links, Tab order stays natural, and screen-reader browse
   mode is unaffected; arrows are a shortcut, not a replacement. Revert: remove
   `handleCardNavigation` from `BoardPage.tsx` and `MobileBoard.tsx`.
7. **01:10 · Column width.** Options: four columns that shrink with the window;
   a minimum width with horizontal scroll. Choice: `minmax(240px, 1fr)` with
   horizontal scroll below that. Reason: between 641 px and about 1200 px of
   content the columns would otherwise get narrower than a card's footer.
   Revert: `grid-cols-4` in `BoardPage.tsx`.
8. **01:15 · Typing in a screenshot.** Options: keep the query in the URL
   (`?q=`) and shoot that route; add a harness option. Choice: a `fills` option
   in the screenshot harness (`[selector, text]` pairs typed after the clicks).
   Reason: a URL query rewritten on every keystroke goes through the router
   (login check, matching) for each character; a harness option is four lines.
   Revert: remove `fills` from `scripts/shots.ts` and `scripts/screenshots.mjs`.
   The URL query is listed under follow-ups for Back navigation.
9. **01:15 · Fixtures for states the cctf-2 board does not show.** Options: only
   cctf-2; extra fixture projects. Choice: `test/fixtures/v2/board.ts` with an
   empty project (`cctf-3`) and a `board-states` project (one worker per
   `BoardState`, one with a long title and a 40-character branch slug), served
   by `projectStreams()` and by `GET /api/projects/:id` but not listed in
   `GET /api/projects`, so other screens and the sidebar keep showing cctf-2
   only. Reason: the brief asks for fixtures for every drawn state; one fixture
   test asserts each worker derives its state with the protocol's
   `deriveBoardPlacement`. Revert: delete `board.ts`/`board.test.ts` and their
   three hooks (index, project-streams, mock-api).
10. **01:20 · Failed glyph.** Context: SPEC's icon list has no crossed circle;
    V2BoardCards.html draws one for "Failed". Options: add an icon to
    `ui/Icon.tsx`; draw it in the board. Choice: an inline SVG in
    `BoardStateIcon.tsx`. Reason: keeps the shared icon set equal to SPEC's
    list. Revert: add `x-circle` to the icon set and use `Icon`.
11. **01:25 · Imports from other features.** Context: the README says features
    do not import each other (except auth); the brief tells the board to use
    `useProjectBoard` and to call the projects feature's dialog, not copy it.
    Choice: the board imports `features/projects` (`useProjectBoard`,
    `ProjectAvatar`, `openProjectTask`) and nothing else from other features.
    Reason: the brief's contract. Revert: n/a (would need those pieces moved to
    `lib/`).
12. **Later, on the orchestrator's instructions · Project page kind and "+
    Task".** Options while the projects feature lacked them: page kind `page`
    with the project-less dialog (interim); then the project page kind. Choice:
    the board's top bar is `{ kind: 'project', projectId }` (one "+ Task", the
    projects feature's), the empty column calls `openProjectTask(projectId)`;
    `/projects/none/board` keeps the page kind. Revert: `topBarPage` in
    `BoardPage.tsx`, `EmptyColumn.tsx`.

### 2026-12-12 08:55 CET — PR #27 (git and review protocol): worker decisions

All on 2026-12-12 (Europe/Paris). Nobody could be asked; each entry says how to
revert.

1. **00:58, a credential travels over HTTP, not over the WebSocket.** Context:
   how a runner obtains a git credential. Options: a `session.*` runner command;
   a request and response pair of WebSocket frames, as the workspace RPC; an
   HTTP route with the runner token, as the attachment download. Choice: HTTP.
   Reason: commands are stored in `runner_commands` and resent, frames are
   buffered and can be logged, and neither should ever hold the secret; an HTTP
   answer is read once by the code that asked, works while the WebSocket
   reconnects, and an older server answers a plain 404 that the runner treats as
   `not_configured`, so no server capability is needed. The correlation id is
   kept (`requestId`, echoed) for logs. Revert: move the same request and
   response schemas into two frame types.
2. **01:00, the server takes the repository from the session row.** Context: "a
   runner only gets a credential for the repository of a session attached to its
   sandbox". Options: trust the repository named by the request; compare it and
   issue for the session's own. Choice: the second (`decideGitCredential`,
   `sameRepository`). Reason: a request can then never obtain a credential for
   another repository, nor make git send one to another host. Revert: none
   wanted.
3. **01:00, `push` is for workers with a branch; no pull request permission in a
   sandbox.** Context: least privilege. Options: give the sandbox
   `pullRequests: write` so the agent runs `gh pr create`; let the server open
   pull requests. Choice: the server opens them. Reason: the credential stays
   limited to the repository's content, and a reviewer or orchestrator can never
   push. Known limit: a git host limits a credential to a repository, not a
   branch. Revert: add an operation and a rule in `decideGitCredential`.
4. **01:02, every new event is written by the runner.** Context: who assigns
   `seq`. Options: let the server append during a session; send a command and
   let the runner write the event. Choice: the runner, for all six events and
   for `user.message` with a source. Reason: the existing rule (the server
   writes only while no runner owns the session) is what keeps one order without
   races; prompts already work this way. Consequence: a session that ended, or a
   runner without the capability, gets no event, and the server's rows are the
   truth. Revert: would need a new ordering scheme; not planned.
5. **01:03, the agent's request is an event, the user's a synchronous call.**
   Context: "the agent's or user's request to open a pull request". Options:
   both as events through the runner; both as REST; one each. Choice:
   `pull_request.requested` for the agent (durable, handled once, visible in the
   timeline), `POST /api/sessions/:id/pull-request` for the user (an immediate
   answer or error, and it works for a session that ended). Revert: add a
   command that makes the runner write the request for the user too.
6. **01:03, one pull request per session, from its branch to the project's
   default branch.** Context: `SessionSummary.pullRequest` is singular. Choice:
   neither request can name a head or a base. Reason: the server never opens a
   pull request for a branch that is not the session's. Follow-up: sibling
   branches and stacked pull requests.
7. **01:05, no URL and no strict branch name in event payloads.** Context: a
   redacted event must stay valid, and `z.url()` is not a string schema for the
   redactor (checked against the installed zod). Options: special replacement
   values per format; keep formats out of events. Choice: branch names in events
   are plain bounded text, commit ids are identifiers, no payload carries a URL
   (the page of a pull request comes from the server's rows). Reason: also
   removes a phishing vector, since a sandbox writes these events. Revert: add a
   format with a whole-value replacement in the redactor, as for media types.
8. **01:06, checks and reviews: what the client cannot tell is not guessed.**
   Context: DTOs must be expressible from the git host client. Choices: a check
   result the server does not know is `failing`; every check counts, since the
   client does not say which are required; a built-in review counts only for the
   commit it reviewed; `required` is true until project settings say otherwise.
   Revert: change `checkRunState`, `reviewStateOf` or the server's `required`.
9. **01:08, `state` keeps the first PR's enum and `draft` is a separate flag.**
   Options: replace `draft` in the state by the flag; keep both. Choice: both,
   tied by a rule (an open pull request is in the `draft` state exactly when the
   flag is set). Reason: the board enums stay as they are. Revert: none needed.
10. **01:09, the four toggles live on the session, "Auto review" included.**
    Context: the settings mockup has a project default for auto review "you can
    still toggle per session". Choice: `SessionSummary.automation` with four
    booleans; responses default to all off; `DEFAULT_WORKER_AUTOMATION` (fixes
    on) is what new workers start with once implemented. Project defaults and
    the reviewer agent in project settings are left to the settings protocol
    change, to avoid defining `ProjectSettings` twice. Revert: move a toggle to
    project settings.
11. **01:10, a conflict is fixed under "Automatically fix CI failures".**
    Context: the board has `fixing_conflicts`, the mockup has no toggle for it.
    Options: a fifth toggle; no automatic fix of conflicts; the CI toggle.
    Choice: the CI toggle, with its own source `merge_conflict`. Revert: add a
    toggle; the source stays.
12. **01:10, the prompt source is a strict union, gated by `prompt.source`.**
    Options: free-form object; discriminated union. Choice: union with four
    kinds, absent for the user. Reason: precise, and the redactor can keep its
    constants. Cost: a later kind needs its own capability. Revert: none wanted.
13. **01:12, Activity is derived, not stored.** Context: brief item 5. Choice:
    `sessionActivityEntries(events, session)`; no route, no frame. Reason: every
    row of the mockup comes from an event or from the session. Limit: what
    happens on the git host without an event (a merge, a human review) is not a
    row. Revert: add an activity table and route.
14. **01:14, a review run is a server row completed by an event of the reviewer
    session.** Options: the reviewer answers over a new RPC; it writes an event.
    Choice: `review.submitted`, accepted only from the run's own reviewer
    session. Reason: durable, ordered, and in the reviewer's timeline. One run
    at a time per session; `rerun` only for the user.
15. **01:20, "Auto review" tries a head commit once.** Context: found while
    writing the tests: a review that fails would be requested again forever.
    Choice: for the automation, any earlier run of the head commit, even
    cancelled or failed, gives `already_reviewed`; the user can always ask
    again. Revert: change `decideReviewRequest`.
16. **01:15, only one rule between verdict and comments.** Choice: an approval
    has no `blocking` comment. Reason: redaction can leave out a comment whose
    path holds a secret, and the event must stay valid, so no rule may require a
    comment. Severities: `blocking`, `suggestion`, `nit`.
17. **01:16, notification texts differ from the mockup in two places.** The
    mockup says "The orchestrator approved this pull request" and "A required
    check failed". Choice: "The reviewer approved this pull request." (the
    product name is defined in `naming.ts` only, and the reviewer is a role) and
    "A check failed." (the client does not say which checks are required).
    Revert: edit `notificationText`.
18. **01:17, four notification types, as the mockups show.** Options: add
    `pr_merged`, `session_failed`. Choice: not now; they have no design. Revert:
    add a type with its text, tone and trigger.
19. **01:22, the pushed message carries no URL.** Context: found while testing
    sizes: with a pull request URL of up to 2,000 characters a message could
    exceed the 4 KiB of a push service. Choice: no URL, texts cut to 120, 240
    and 160 characters; a click opens the session in the app. Revert: add a
    bounded URL field.
20. **01:22, the push endpoint is `https`, a domain name, no credentials; no
    list of push services.** Reason: a list would go stale; the backend must
    refuse private addresses when it sends.
21. **01:24, the pull request and the reviews are frames of the session
    stream.** Options: new streams; poll; snapshot frames next to `status`.
    Choice: `pull-request` and `reviews` snapshot frames. Reason: one connection
    per open session, and clients that do not know a frame ignore it.
22. **01:26, a fixture for three composer events that had none.** Context: "a
    compatibility test on today's events": `session.configured`, `agent.models`
    and `prompt.cancelled` had no stored example. Choice:
    `composer-events-v1.json`, checked against the schemas of `origin/main`
    before this change. Revert: delete the file and its use in `compat.test.ts`.
23. **01:33, rebased onto `main` before the first push.** `main` had gained #10,
    #13, #19, #20 and #22. One conflict, in
    `apps/runner/test/unsupported-commands.test.ts` (kept both sides). The git
    host interface merged with #13 is identical to the one this change was
    designed against.

24. **01:45, a held credential is bound to its repository (review comment on
    `docs/protocol.md`).** Context: the docs said a runner keeps a credential
    "per session and operation". The reviewer pointed out that git asks its
    helper about every HTTPS remote of a session, so a cached write token could
    be handed to another host before the server ever sees `repoUrl`. Real: the
    server's comparison only runs when it is asked. Options: document a wider
    cache key; make the rule executable. Choice:
    `canReuseGitCredential(held, request, now)`, which requires
    `sameRepository`, the same operation and enough validity; the docs name it
    as the only way to reuse a credential, add that the helper is set for the
    repository's URL only (defence in depth: an agent can change git's
    configuration, so the check stands on its own), and that the helper answers
    nothing when git gives no path. Reproduced first: against the rule as
    documented, three of the new tests fail ("never hands a cached write token
    to another host…"). Revert: none wanted.
25. **01:50, rebased a second time, after #15 landed.** GitHub reported a
    conflict in the three files outside the protocol that #15 also changed. Kept
    `main`'s side and added this change's lines: `automation` in the mapper, the
    two new commands next to `session.stop_task` in the runner, the test
    adjusted. Pushed with `--force-with-lease`.
26. **01:58, one limit for the page of a pull request (review comment on
    `pull-requests.ts`).** Context: the detail accepted a page of up to 2,000
    characters (`HttpsUrlSchema`) and the summary of the first protocol change
    500, so `toSessionPullRequest` could turn a valid detail into an invalid
    `SessionPullRequest`. Real. Options: cut the URL in `toSessionPullRequest`
    (a cut URL is another URL); raise the summary's limit (changes a contract of
    the first PR); share the summary's schema. Choice: `PullRequestUrlSchema`,
    exported from `board.ts` and used by the summary, the detail and the
    notification's pull request link, which had the same mismatch. Reproduced
    first: a detail with a 501-character page parsed and its summary did not.
    Revert: none wanted.
27. **01:58, look-alike commits stay apart in the Activity (review comment on
    `activity.ts`).** Context: to list a rebased commit once, commits were
    matched by subject and author date in every push, so two different commits
    of one ordinary push (two `fix tests` in the same second) gave one row.
    Real. First choice: keep that matching for forced pushes only. Reproduced
    first: four of the new tests failed. Superseded by decision 28, which
    removes the matching altogether.

28. **08:03, a look is no evidence: the event says which commit was rewritten
    (review comment on `activity.ts`).** Context: with the matching kept for
    forced pushes, a push A, B followed by a forced push to A, C (C another
    change with A's subject and author date) lists only C, and A, still in the
    history, absorbed it: C had no row. Real: the fold cannot know which commits
    a forced push removed. Options: tell commits apart by id only (a rebase then
    lists every commit twice); let the event supply the evidence. Choice: both
    halves of the reviewer's rule. `branch.pushed` commits carry `replaces` (the
    removed commit this one rewrites, by patch id (see decision 31 for which
    one), in a forced push only; the schema refuses it in an ordinary push,
    twice for the same commit, or for a commit the push lists), and the fold
    uses ids and `replaces` only. A row whose commit was rewritten stays and
    takes the new subject, so a reworded commit shows its message of now. Since
    the event type is introduced by this PR, the field is required and nullable,
    and the fixture of this PR was updated (a rebase was added to it).
    Reproduced first: the reviewer's scenario failed against the pushed code.
    Revert: drop `replaces`; a rebase would list its commits twice.
29. **08:07, rebased a third time, after #23 and #24 landed.** No textual
    conflict, but #23 made the runner announce `workspace.rpc`, and the sentence
    this change writes about what the runner announces would have been false
    after the merge. Rebased, sentence corrected (its own commit), gate run on
    the new base. #29 landed while the next fix was written; it touches nothing
    of this change and was included in the same rebase. Pushed with
    `--force-with-lease`.
30. **08:14, a rejected credential is dropped, and the next one is fresh (review
    comment on `docs/protocol.md`).** Context: the docs said the helper ignores
    `erase`. Git calls `erase` when the host rejects a credential (a token
    revoked before its `expiresAt`), so the runner would have kept handing out
    the rejected token until it neared expiry. Real. Options: document the
    eviction only; also let the runner tell the server. Choice:
    `mustEvictGitCredential(held, erased)` (same repository, and the same token
    or no password named; an older token drops nothing), and a `fresh` field on
    the request (default false) for the first request after an eviction, which
    makes the server ask its git host client for a new credential
    (`issueRepositoryCredential` with `fresh: true`, the option that client has
    for this case) and never answer a cached one. To keep a sandbox from making
    the server mint tokens in a loop, the server issues one fresh credential per
    session and operation per minute (`GIT_CREDENTIAL_FRESH_INTERVAL_MS`) and
    answers `rate_limited` otherwise; the helper never hands git a token that
    git erased. Reproduced first: with `erase` ignored, three of the new tests
    fail. Revert: remove `fresh`; the server's own check of a cached token would
    then be the only way a rejection is noticed.

31. **08:30, the patch id that pairs rewritten commits keeps whitespace (review
    comment on `git.ts`).** Context: the TSDoc and the docs named
    `git patch-id --stable` as the runner's way to establish `replaces`. The
    reviewer pointed out that it strips whitespace, so a commit that adds a line
    after an `if` and one that adds it indented inside the `if` get the same id;
    the forced push swapping them would hide a behaviour-changing commit. Real,
    and checked with git: the two diffs have the same id with `--stable` and
    with the default, and different ids with `--verbatim`, which still pairs the
    same change under other line numbers, another message and another blob.
    Choice: the comparison is a constant of the protocol,
    `PUSHED_COMMIT_PATCH_ID_ARGS` = `git patch-id --verbatim` (git 2.39 or
    later; the sandbox image pins 2.39.5), with a test that runs git on those
    diffs; a runner whose git lacks the option sets no `replaces`, so the
    failure mode is a commit listed twice, never one hidden. Reproduced first:
    with `--stable` in the constant, two of the new tests fail. This makes git
    (2.39 or later) a requirement of the protocol package's unit tests. Revert:
    none wanted.

32. **08:34, rebased a fourth time, on the orchestrator's request, in the same
    push as the fix of decision 31.** `main` had gained #25 and #32. No
    conflict. `git range-diff` shows the six commits already pushed unchanged by
    the rebase; the only change beyond it is the one commit of decision 31
    (`docs/protocol.md`, `packages/protocol/src/git.ts`,
    `packages/protocol/src/git.test.ts`). No exported name of the package was
    removed or renamed; one was added (`PUSHED_COMMIT_PATCH_ID_ARGS`). Pushed
    with `--force-with-lease`.

### 2026-12-12 08:59 CET — PR #30 (Files panel): worker decisions

- 2026-12-12 01:10 CET. **Where the filter lives.** V2WorkerFiles.html draws
  "Filter files" (240px) in the top bar after the panel switches, not in the
  panel. Options: inside the panel above the tree; in the top bar through a new
  extension point. Chose a generic `SidePanelTab.Toolbar` drawn there while the
  panel is beside the chat, and at the top of the sheet otherwise (phones,
  narrow windows). Reason: matches the mockup, and V2WorkerBrowser.html puts its
  URL field at the same place. Revert: drop `Toolbar` from `filesPanelTab` and
  render `FilesToolbar` at the top of `FilesTab`.
- 2026-12-12 01:12 CET. **Where the preview opens.** No mockup shows a preview.
  Options: split the 400px column (tree above, preview below); replace the tree
  with a back control; a modal. Chose replacing the tree with a back control (←
  or Escape, focus returns to the row): 400px is too narrow for a useful split,
  and the sheet on phones has even less room. Revert: render `FilePreview`
  beside `TreeView` in `FilesTab`.
- 2026-12-12 01:15 CET. **"Expand panel" and "changed only".** The mockup's
  "Expand panel" button (top bar) is not in this task's scope; its slot holds
  **Refresh files** (the task asks for a refresh action; same 34px icon button).
  The mockup shows no "changed only" toggle, so there is none. Revert: swap the
  icon button in `FilesToolbar`.
- 2026-12-12 01:20 CET. **How the panel learns that a turn completed.** The tab
  only receives `sessionId`; the events live in `useLiveSession`. Options: watch
  the session snapshot (status frames only come on row changes, not per event);
  edit `use-live-session.ts` (changed by #24 and #25); a lib-level signal
  published by `useSessionStream`. Chose the signal
  (`lib/session-event-signal.ts`, in memory, carries what just arrived, never
  state). History replayed at load is ignored by comparing seqs with the
  snapshot's `lastSeq` when the panel first sees it. Revert: delete the file and
  the publish line; the panel then refreshes only on the button and on mount.
- 2026-12-12 01:25 CET. **Request budget.** The runner answers every request;
  the server allows 8 per runner connection and answers `busy` beyond. Chose a
  client lane of 4 per session, retries only for `busy` and network failures
  (not for `timeout`, which already waited 10 s, nor
  `runner_unavailable`/`unsupported`: those show a Retry button), 30 s stale
  time and no refetch on focus; the badge's and the panel's refreshes of one
  event are coalesced (see the 08:03 entry). Query keys start with
  `['workspace', id]` so refreshing the session snapshot never asks the runner.
  Revert: `MAX_REQUESTS_IN_FLIGHT`, `retryWorkspaceRequest` and
  `WORKSPACE_STALE_MS` in the files folder.
- 2026-12-12 08:03 CET. **Refresh during a read** (review comment). A refresh
  that came while a read was in flight reused it (`cancelRefetch: false`); that
  answer, read before the turn changed the workspace, cleared the invalidation
  and left the old listing. Options: cancel and restart the read
  (`cancelRefetch: true`: TanStack reuses the request anyway when the query has
  no data yet, and the runner still does the first read); a follow-up read after
  the request settles. Chose the follow-up, per query that was in flight, with
  calls in the same task coalesced (`refreshWorkspace`). The Refresh button uses
  it too. Reproduced first by a failing test that holds a root listing read
  before the turn. Revert: `refreshWorkspace` back to one `invalidateQueries`
  call.
- 2026-12-12 08:21 CET. **Reads removed from the cache** (review comment).
  Clearing the cache (logout, expired login) cancels a read silently, so a read
  watched by `refreshWorkspace` never settled and stayed referenced with its
  data. Chose to drop a query on the cache's `removed` event and stop watching
  when none is left (no alternative needed: the event exists for this). Revert:
  the `removed` branch in `refreshWorkspace`.
- 2026-12-12 08:16 CET. **Focus when a refresh replaces the focused row**
  (review comment). Enter on a folder's error row or ArrowRight onto a loading
  row focuses a row that the next answer removes; focus fell on the page.
  Options: keep the same key for a folder's status rows; restore focus after the
  render. Chose to remember the focused row's key (cleared when focus moves
  elsewhere; a blur with no new target only clears it if the row is still in the
  page) and, in a layout effect, focus the row that takes its place when that
  row is gone and focus is on the page. Revert: the `focusedKey` lines and the
  layout effect in `FileTree.tsx`.
- 2026-12-12 08:07 CET. **One refresh subscriber per session page** (review
  comment). With the phone sheet closed no files view was mounted, so a turn
  completing then was missed and a reopened tab reused its listing for up to 30
  s. Options: drop the stale time; a watcher registered as an invisible top-bar
  action; one hook in the session page. Chose
  `useWorkspaceAutoRefresh(sessionId)` in `SessionPage.tsx` (2 lines): it marks
  the workspace queries stale whatever is shown, and the panel and badge only
  read state. Revert: call it from `FilesTab` and `useFilesBadge` again.
- 2026-12-12 08:07 CET. **A deleted open file** (review comment). TanStack Query
  keeps the last data when a refetch fails, so the old text stayed after the
  file was deleted. Chose to let `not_found`, `not_a_file` and
  `outside_workspace` win over the cached content (other errors, such as a
  timeout, keep it: the file is probably still there). Revert: `GONE_CODES` in
  `FilePreview.tsx`.
- 2026-12-12 08:07 CET. **Extension lookups** (review comment).
  `BINARY_KINDS[ext]` returned `Object.prototype` for `capture.__proto__` (a
  valid name), which React cannot render. Chose `Map`s for both extension tables
  and for the stored expanded folders. Revert: none wanted.
- 2026-12-12 01:28 CET. **Ended sessions.** A terminal session has no runner, so
  every request would fail with `runner_unavailable`. Chose to send none and
  show "Session ended" (no badge). Revert: drop `ended` from
  `useWorkspaceSession`'s `readable`.
- 2026-12-12 01:30 CET. **Git marks.** As in the mockup: letters on files only
  (folders are not marked; ignored folders and files are dimmed); the protocol's
  `new` (untracked or added) shows as **U** like the mockup's untracked file.
  Revert: `gitMark` and the `mark` lines in `FileTree.tsx`.
- 2026-12-12 01:32 CET. **Error wording.** The server's messages are terse ("No
  connected runner for this session"). Known codes get a sentence of their own;
  `internal`, `invalid_request`, `not_a_*` and failures without a code show the
  API's message. Revert: `describeWorkspaceError`.
- 2026-12-12 01:35 CET. **Remembered folders.** `localStorage` key
  `files.expanded`: expanded paths of the 30 most recently changed sessions, at
  most 500 each (a view preference, never workspace data). Revert:
  `files-view.ts` (`readStored` / `writeStored`).
- 2026-12-12 01:40 CET. **Fixture error session.** The harness cannot type nor
  override answers per shot, so santa-badge's workspace always answers `timeout`
  to show the error state in a screenshot. Revert: `workspaceOf` in
  `test/fixtures/v2/workspace.ts`.

### 2026-12-12 09:13 CET — PR #18 (projects backend): worker decisions

1. **2026-12-12 00:05 CET: how the project stream learns about changes.**
   Context: the brief asks for a "project X changed" signal, but status and
   activity change on every runner batch, and `EventLogService` does not know a
   session's project when it publishes. Options: (a) publish `project.changed`
   on every event batch, which needs a project lookup per batch or the project
   id threaded through every caller; (b) a relay that maps `session.changed` to
   `project.changed`, costing one query per signal per instance and duplicating
   signals with several instances; (c) `project.changed` for project-level
   changes (creation, deletion, metadata, project edits), while each stream
   follows `session.changed` for the sessions it already sent. Choice: (c).
   Reason: no extra query per event batch; an unknown session id costs one map
   lookup; new sessions always come with `project.changed`; the 10 s full
   re-read covers any lost signal. Revert: publish `project.changed` from
   `EventLogService.notifyAppended` with the project id read in `advance`
   (`returning project_id`).
2. **2026-12-12 00:05 CET: stream state.** Options: full snapshot frames on
   every change; diffs against per-connection state; no state with a frame per
   signal. Choice: each connection keeps what its client holds (JSON of active
   sessions sent, ids of archived ones up to 5,000, the project) and sends the
   differences of a fresh read. Reason: the protocol's upsert and removal frames
   need to know what the client has, and removals of archived sessions can only
   be noticed this way. A lost signal is recovered by the next full re-read, and
   Postgres stays the only source of truth (this state is a per-connection
   cache, dropped on disconnect). Revert: replace `ProjectStream` with
   re-sending `snapshot`.
3. **2026-12-12 00:05 CET: backpressure on the project stream.** Options: buffer
   everything (F18); drop the connection when the buffer is full; skip frames
   while `write()` returns false and re-read everything after `drain`. Choice:
   skip and re-read. Reason: at most one frame beyond the socket buffer is held,
   and the client still converges without reconnecting. Revert: in
   `ProjectStream.write`, close instead of setting `blocked`.
4. **2026-12-12 00:05 CET: login revalidation on the project stream.** Context:
   the brief says to close on logout or expiry "where the existing session
   stream does". On `main` it does not (F17); PR #7 adds it, checking before
   data writes and every second. Choice: the project stream does the same now
   (and fails closed when a check errors or stalls). Reason: a new stream should
   not reintroduce F17. Revert: drop `authorized` from `ProjectStreamSource`.
5. **2026-12-12 00:05 CET: default branch lookup.** Options: `git ls-remote`
   (the server image has no git); the GitHub API (GitHub only, rate-limited);
   git smart HTTP `info/refs`. Choice: smart HTTP, bounded (5 s, 64 KiB, no
   redirects), falling back to `main`, switchable with `ORCH_REPO_HEAD_LOOKUP`
   (tests set `false`). The request reaches public addresses only, checked when
   the socket connects (Decision 17). Only a branch name that passes
   `GitBranchNameSchema` is kept. Revert: set `ORCH_REPO_HEAD_LOOKUP=false`
   (always `main`), or remove `DefaultBranchResolver`.
6. **2026-12-12 00:05 CET: when a worker gets its branch.** The protocol table
   says "once the server created it", while #8's plan says
   `branch = workerBranchName(prefix, unique slug)` at creation. Choice:
   assigned at creation, for workers in a project only (orchestrator and
   reviewer: null; project-less: null). It is the name the sandbox git work (out
   of scope) will use. Revert: leave `branch` null in `create` and set it where
   the branch is pushed.
7. **2026-12-12 00:05 CET: validation errors on session creation.** Choice:
   unknown or foreign project or parent → 404 (never reveals another user's
   data); archived project → 409; `repoUrl` different from the project's, or a
   parent from another project → 400. Revert: adjust the throws in
   `SessionsService.create`.
8. **2026-12-12 00:05 CET: project list.** Choice: archived projects included
   (the client filters on `archivedAt`), sorted in Node with
   `Intl.Collator('en', {sensitivity: 'base', numeric: true})`. Reason: Postgres
   in the Alpine image collates by code point (`Ü` after `z`), and a user's
   project list is small. Revert: add `?archived=` filtering and/or an ICU
   collation in SQL.
9. **2026-12-12 00:05 CET: list bound.** `GET /api/sessions` returned at most
   200 sessions; it is now 500 for every scope, and the board and the stream use
   the same bound. Reason: the stream's active list should be the whole sidebar
   in practice. Revert: `MAX_LISTED_SESSIONS`.
10. **2026-12-12 00:05 CET: backfill of `last_activity_at`.** Options: the last
    event's `ts`; `updated_at`. Choice: `updated_at`, the value the API already
    reported as `lastActivityAt`, so nothing jumps on upgrade. Revert: update
    from `max(session_events.created_at)` in a later migration.
11. **2026-12-12 00:05 CET: agent settings at creation.** First version: stored
    and always written in `session.created`. Superseded by Decision 16: #15's
    rule now applies.
12. **2026-12-12 00:05 CET: no `.env.example` entry.** `ORCH_REPO_HEAD_LOOKUP`
    defaults to `true`, which compose wants; it is documented in
    `apps/server/README.md`. Editing compose would conflict with #12. Revert:
    add it to `deploy/compose/.env.example` and the server's environment in
    compose.

13. **2026-12-12 00:30 CET: rebase on #7 (F17).** The project stream already
    revalidated the login, the same way #7 now does for the session stream.
    `docs/protocol.md` gains one sentence saying the project stream does too.
    The migration test now applies "every registered migration that sorts before
    the projects one" (`MIGRATIONS` is exported for it), so it survives
    renumbering. Revert: un-export `MIGRATIONS` and list the earlier migrations
    in the test.
14. **2026-12-12 00:35 CET: overlap with #15 (composer backend), which merges
    first.** #15's migration also adds `sessions.model`, `effort` and
    `approval_mode`. When #15 is on `main`, this branch is rebased: the
    migration stops adding those three columns; the schema types and the
    `session.created`/`session.attach` settings come from #15 (written only when
    chosen); the project, role, title, branch and parent logic stays. Revert:
    n/a (merge order set by the orchestrator).
15. **2026-12-12 00:46 CET: rebase on #16, #9, #17, #13 and #10: migration
    number and drain deadline.** The orchestrator assigned `0005-projects`, so
    the migration was renamed now (commit
    `chore(server): number the projects migration 0005`). Kysely refuses a
    migration that sorts before one already applied, so **#15 (`0004-composer`)
    must merge before this PR**. #17 (F18) made the session stream close a
    connection that does not drain within 30 s. The project stream already
    bounded its memory by skipping frames, but a stalled or gone reader kept its
    timers and its once-a-second login check. It now ends after 30 s without
    drain too (failing unit test first, then the fix; `drainTimeoutMs` in
    `PROJECT_STREAM_TIMINGS`), and the reconnecting client gets a new
    `snapshot`. Revert: remove the `drainTimer` in `ProjectStream.write`.

16. **2026-12-12 01:48 CET: rebase on #15 (composer), #20, #22 and #19.**
    Conflicts in `database.ts`, `schema.ts`, `mappers.ts` and
    `sessions.service.ts`. Resolution: `0005-projects` no longer adds or drops
    `model`, `effort` and `approval_mode` (fixed inside the first commit, so no
    commit in the history adds them twice); the schema types for those columns
    are #15's; `create` keeps #15's `choseApprovalMode` and `settings` (in
    `session.created` and `session.attach` only when chosen) together with the
    project's repository URL, branch, role, title and parent; #15's
    `session.configured` and `agent.models` projections stay in the ingest loop
    next to the status and activity projection; the mapper reads every column
    (mine, which includes #15's). Two sentences of `docs/protocol.md` that said
    agent settings and attachments waited for #15 were corrected (docs-only
    commit). Revert: n/a.

17. **2026-12-12 08:04 CET: review round 1, lookup restricted to public
    destinations.** Context: the reviewer showed that `RepoUrlSchema` checks
    only the syntax, so a hostname resolving to loopback, a private network or
    `169.254.169.254` reached services visible from the API server. Options: an
    allowlist of git hosts (GitHub, GitLab, Bitbucket), which is simple but
    refuses self-hosted public forges; checking the DNS answer before the
    request, which leaves a gap if a second lookup returns a different address;
    checking at connection time. Choice: connection time, through `node:https`
    with a `lookup` that drops every non-public address (a `net.BlockList` of
    loopback, private, link-local, CGNAT, documentation, benchmarking, multicast
    and reserved IPv4 ranges, and IPv6 unspecified/loopback/IPv4-compatible,
    NAT64, 6to4, Teredo, documentation, ULA, link-local, site-local and
    multicast; IPv4-mapped addresses are matched against the IPv4 rules). IP
    literals are checked directly, because no lookup runs for them. A refusal
    fails with `ENONPUBLIC` and the project falls back to `main`. No new
    dependency (`fetch` gives no access to the socket's lookup without
    `undici`). Revert: `ORCH_REPO_HEAD_LOOKUP=false`, or `publicHttpsGet` →
    `fetch`.

18. **2026-12-12 08:07 CET: review round 1, the other three comments, and the
    rebase on #23 and #24.** Parent lock: `FOR KEY SHARE`, the lock a
    foreign-key check takes, which conflicts with `DELETE` but not with updates
    of non-key columns (alternatives: `FOR UPDATE`, which blocks the parent's
    status writes for no reason; catching the foreign-key error, which hides the
    race instead of ordering it). Archived count: tell the client about every
    archived session it has not seen with one archived `session` frame (the
    protocol's upsert: an archived session leaves the active list), rather than
    a count-only frame the protocol does not define. Drain timeout: destroy when
    the buffer is full, as the session stream does. Rebase: `app.module.ts`
    keeps `WorkspaceController` (#23) and `ProjectsController`. Revert: the
    matching commits.

19. **2026-12-12 08:23 CET: review round 1, snapshot reads for the project
    stream.** Options: one statement for the count and the ids only (what the
    comment asked); one repeatable-read transaction for every read of a refresh.
    Choice: both, because the active list and the follow-up lookups can disagree
    with the count the same way. Read-only repeatable-read transactions take no
    locks and never fail with serialization errors in Postgres. The stream's
    source interface became `readScope(pick)` / `readSessions(ids)`. Revert:
    make `SessionsService.snapshot` call its reads on the pool.

20. **2026-12-12 08:25 CET: review round 1, a held session pushed out of the
    list bound.** Options: keep following such sessions (the per-connection
    state and the lookups of every refresh grow past the bound); send
    `session-removed` (that frame means "deleted", which would be false); end
    the stream so the client reconnects to the bounded list. Choice: end the
    stream, as the reviewer suggested; it only happens above 500 active sessions
    in one scope. Archived sessions past the 5,000-id bound need no reset of
    their own: the client holds no row for them, and the count change their
    deletion makes is covered by Decision 21. Revert: the commit.
21. **2026-12-12 08:39 CET: review round 1, an archived count no frame
    carries.** Options: a count-only frame (not in the protocol); a mid-stream
    `snapshot` (not in the protocol either: `snapshot` is the first frame of a
    connection); end the stream so the client reconnects. Choice: reconnect, as
    the reviewer suggested, only when a full refresh finds a count different
    from the last one the client received and no frame is written or waiting
    (behind, or coalesced) to carry it. Revert: the commit.

22. **2026-12-12 08:59 CET: rebase on #27 (git, pull request, review and
    notification contracts) and #33.** `SessionSummary` gained a required
    `automation` field and `UpdateSessionRequest` an optional one. The mapper
    returns `automation` all off (not stored yet, like `pullRequest`), and
    `PATCH /api/sessions/:id` accepts `automation` and ignores it until session
    automation is implemented (documented). Conflicts resolved in `mappers.ts`
    and `docs/protocol.md` ("Planned routes" keeps #27's new routes, minus those
    this PR and #15 implement). The stream unit tests' session factory gets the
    new field (separate test-only commit). Revert: n/a.

### 2026-12-12 09:22 CET — PR #21 (runner buffer limits and blob cleanup): worker decisions

- **2026-12-12 00:26 CET — Runner retention.** Considered rotating the whole
  event buffer, keeping the complete history, and checkpointing only the
  acknowledged prefix. Chose checkpointing to preserve the unacknowledged
  backlog and recovery state. Raising the log budget delays compaction. Removed
  history can be recovered from a database backup that includes it.
- **2026-12-12 00:29 CET — Chunk budgets.** Considered using only the protocol
  size ceiling, limiting each connection independently, and imposing both
  per-event and shared server budgets. Chose configurable 32 MiB and 64 MiB
  budgets so concurrent incomplete events have a single bound. Adjust both
  settings to raise the allowance. New runners inherit the per-event setting
  within the shared budget.
- **2026-12-12 00:30 CET — Blob quotas.** Considered limiting only individual
  writes, maintaining a database byte ledger, and measuring existing local
  files. Chose to account for files already on disk so legacy blobs and files
  awaiting deletion count toward quota without a backfill.
- **2026-12-12 00:31 CET — Cleanup retries.** Considered cleanup only in the
  error handler, finite job retries, and Postgres deletion intents. Chose
  durable intents that keep retrying and isolated each ingest attempt's prefix
  from subsequent retries. Reverting the worker would pause cleanup on existing
  rows. Drain those rows before removing the table.

- **2026-12-12 00:43 CET — Updated base.** Rebased onto `fba403a` after F14 and
  F18 landed. Combined the F14 shutdown deadlines with F21 resource budgets in
  runner configuration, Compose and the README. Each group can be configured
  independently.

- **2026-12-12 01:02 CET — Quota fallback after review.** Considered retrying an
  unwritable result and accepting any resend with the same retained prefix.
  Chose to acknowledge the preview and store a SHA-256 digest of the original
  redacted output and its truncation flag in migration `0006`. This keeps all
  sessions on the socket moving and makes different discarded suffixes a
  sequence conflict. Raising the quota allows future results to be stored in
  full. Existing previews remain append-only.

- **2026-12-12 01:13 CET — F09 replay integration.** Rebased after `fd739da`
  changed runner replay to read pages from disk. Chose to preserve byte-for-byte
  suffixes and keep replay positions stable across compaction, so an in-flight
  replay can continue using its existing cursor. Reverting the F21 compaction
  would keep future log bytes on disk. F09 would still replay by pages.

- **2026-12-12 01:26 CET — Local quota accounting after review.** Considered
  walking the store on every write and maintaining a persisted byte ledger.
  Chose a one-time filesystem inventory plus per-session and store totals on the
  mutation queue. Whole-session deletion uses its stored total and nested
  cleanup measures only the removed prefix. A failed disk mutation invalidates
  the totals for the next quota check. Reverting this change restores per-write
  scanning without affecting stored blobs.

- **2026-12-12 01:42 CET — Migration order after review.** Considered enabling
  unordered migration execution and renumbering the provisional migration. Chose
  to keep Kysely’s strict ordering and use the next sequential slot. Main
  initially ended at `0003-login-attempts`. Composer took `0004`, and the merge
  order reserves `0005` for Projects. Blob cleanup uses `0006`.

- **2026-12-12 01:50 CET — Composer recovery during rebase.** Considered
  retaining the whole Composer event history and extending the checkpoint. Chose
  to checkpoint pending command markers, the last model report and the last
  1,000 prompt IDs alongside queued prompt IDs. This preserves restart recovery
  with bounded history. A newer runner can read earlier checkpoints with these
  fields absent.

- **2026-12-12 02:14 CET — Projects integration.** Preserved the Projects
  session activity projection in the transaction that stages F21 blobs and
  stores events. Session deletion commits its cleanup intent with the deletion
  and publishes project and session signals after commit. The upgrade test
  asserts the complete ordered migration suffix, including `0005-projects`
  followed by `0006-blob-deletions`.

- **2026-12-12 08:07 CET — Compaction after small acknowledgements.** Considered
  reclaiming every acknowledged prefix, waiting for a minimum reclaimable share,
  and splitting the journal into segments. Chose to wait for one quarter of the
  budget or larger current file, with an exception for a fully acknowledged log
  because it has no suffix to copy. Skipped compaction still saves `state.json`.
  Reverting the follow-up restores immediate compaction without a format change.

- **2026-12-12 09:15 CET — Final rebase on main.** Replayed the F21 commits
  after Projects merged with `0005`. Kept both workspace request closure and
  chunk release in the runner gateway at shutdown and connection replacement.
  The final base retains workspace RPC, the runner fixes and the third protocol
  revision.

### 2026-12-12 09:25 CET — PR #28 (browser smoke test): worker decisions

- **2026-12-12 01:29 CET** — Considered extracting a stack library. Added a flag
  to the existing harness to keep both scenarios under one teardown. The API and
  browser scenarios now share image builds, the isolated database and teardown.
  Removing the flag and package script restores the API-only entry point.
- **2026-12-12 01:32 CET** — Used Playwright from the web package and held
  in-flight turns at the fake permission card. Resolving the pinned package
  avoids a second dependency declaration, and the permission card makes queue,
  reload and cancel deterministic without sleeping for an assumed turn duration.
  Move the scenario into the web package to remove the package-relative
  resolution, or use a different deterministic in-flight event if the fake
  script changes.
- **2026-12-12 01:39 CET** — Considered changing the runner's event timing.
  Reused the protocol's existing queue fold in the web view to keep the event
  contract intact. This follows persisted acknowledgments across reload and
  supports older turn events. The composer can take over queue presentation once
  H2 lands. The timeline's turn ordering still applies.
- **2026-12-12 01:49 CET** — Rebased before the acceptance runs after the
  composer backend merged. Keeping the original base would have tested the
  earlier runner and API. Re-running verification from the original base would
  require reverting the rebase.
- **2026-12-12 08:02 CET** — Considered moving the bubble in the page after the
  queue changed. Placed it in the timeline fold at `turn.started` so live and
  replayed conversations use the same order. Legacy turns take the oldest
  pending prompt, and cancellation or session end discards pending prompts.
  Reverting the fold change restores acceptance-time placement.
- **2026-12-12 08:09 CET** — Rich timeline #24 replaced the old fold and
  conflicted with the PR. Considered preserving the ordering transformation at
  the page level. Ported it into the new incremental fold so the page can render
  its items directly and replay agrees with live updates. Reverting the port
  restores upstream ordering.
- **2026-12-12 08:28 CET** — H2 merged before this PR. Chose its queue and
  session page in the rebase to preserve its composer behavior. Kept the
  ordering fix in the timeline and adjusted the smoke to H2's Stop button name.
  Removing the smoke and fold changes returns to the merged H2 behavior.
- **2026-12-12 08:52 CET** — Rebased onto current main after the sidebar and
  board merged. Checked whether the new sidebar required locator changes. The
  existing controls and labels still matched in the real-stack smoke, so both PR
  patches remain unchanged. Returning to the previous base would omit the two
  newly merged features from verification.

### 2026-12-12 09:29 CET — PR #36 (web feature registration): worker decisions

- 2026-12-12 09:02 CET. For typed routes, considered broadening the router to
  `AnyRoute`, generating a route list, and feature-local declaration merging.
  Chose declaration merging alongside Vite's eager discovery to keep
  compile-time path and parameter checks without codegen or a shared list.
  Revert by restoring the prior route arrays and removing the augmentations.
- 2026-12-12 09:03 CET. For proof of parity, considered pinning the whole
  registry indefinitely and checking the captured entries in their original
  order. Chose the latter so new features can register without touching the
  historical snapshot. To revert, restore exact snapshot equality and update it
  when adding each feature.
- 2026-12-12 09:05 CET. For screenshot order, considered sorting by filename and
  retaining the existing sequence with feature-owned ordered groups. Chose
  groups to preserve every descriptor, capture order, and resulting filename.
  Revert by flattening the groups into the previous shared list.
- 2026-12-12 09:06 CET. For mock extensions, considered continuing to pass
  endpoint-specific flags through the shared harnesses and having each feature
  contribute endpoint and scenario state. Chose discovered routes and
  feature-local state updates, while keeping the legacy fixture imports and
  `authenticated` shorthand for current callers. Revert by restoring the shared
  dispatcher and moving scenario flags back into the harnesses.

### 2026-12-12 09:45 CET — PR #34 (first-admin setup): worker decisions

- **2026-12-12 08:00 CET: no protocol change.** Context: the protocol track is
  serialized. Options: add `SetupStatusSchema` / `SetupRequestSchema` to
  `packages/protocol`, or keep them local. Choice: local (server zod schema, web
  hand-written validator; `Me` reused). Reason: two tiny DTOs used by one
  controller and one feature; no conflict with the protocol track. Revert: move
  both into `packages/protocol/src/api.ts` and import them on both sides.
- **2026-12-12 08:00 CET: setup mode = both admin variables unset (or empty);
  one without the other is an error.** Options: env wins if either is set;
  error; ignore partial. Choice: error at start, naming the missing variable.
  Reason: a half-configured seed is a mistake to surface, not a silent fallback
  to setup. Revert: relax the check in `loadConfig`.
- **2026-12-12 08:00 CET (amended 08:50 after review): the compose quick start
  uses the setup page; one variable alone keeps its former default.** Context:
  the quick start used to seed `admin@example.com` / `change-me-now` through
  compose defaults. Options: keep seeding in the quick start; empty both
  defaults (requires an upgrade step for a `.env` that set only one; review P2);
  or fill in the missing one only when the other is set. Choice: the last one.
  Neither set → setup mode. One set → the other's former default, as before.
  Both set → unchanged. Existing installs need no step:
  - a `.env` copied from the old example sets both;
  - a `.env` that set one gets the same pair as before (e2e-checked against real
    compose);
  - a `.env` that set neither already has its account, so it gets no token and
    the same login works (integration-tested). Revert: restore
    `${ORCH_ADMIN_EMAIL:-admin@example.com}` /
    `${ORCH_ADMIN_PASSWORD:-change-me-now}`.
- **2026-12-12 08:00 CET: token lifetime 60 minutes, fixed.** Options: no
  expiry, 1 h, 24 h, configurable. Choice: 1 h, not configurable. Reason: the
  owner normally does the setup right after the first start; a restart prints a
  fresh token if they come back later, and the expired message says so. Revert:
  change `SETUP_TOKEN_TTL_MINUTES`.
- **2026-12-12 08:00 CET: one global quota bucket for setup.** Options: per
  email (attacker picks emails: no limit), per client IP (all the same behind a
  proxy, easy to rotate with IPv6), global. Choice: global, five per 60 s, plus
  login's four checks in flight per server. Reason: the secret is the token, so
  the cap should be on total guesses. Downside: anyone who can reach the server
  during the window can delay the setup by a minute at a time (documented).
  Revert: change `SETUP_ATTEMPT_BUCKET` to a per-request key.
- **2026-12-12 08:00 CET: check order 400 → 409 → 429 → 403 → hash →
  transaction.** Reason: input errors and "already done" cost nothing and reveal
  nothing the GET does not, so they are not charged to the quota; a wrong token
  is refused before scrypt runs. Revert: reorder in `SetupService.complete`.
- **2026-12-12 08:00 CET: concurrency by a table lock on `users`
  (`share row exclusive`) plus a `for update` lock on the token row.** Options:
  advisory lock, a unique constraint, a serializable transaction. Choice: the
  table lock. It blocks every other insert into `users` until the setup commits,
  so "fails if any user exists" holds against any writer, not only other setups.
  Logins (row share locks) are not blocked. The token start-up upsert takes the
  same lock first, so the lock order is the same everywhere. Revert: remove
  `lockUsers` (the integration test then sees three admins).
- **2026-12-12 08:00 CET: a separate logger method for the one unredacted
  line.** Options: write to stdout directly from `SetupService`, a generic
  "unredacted" flag, or a named method. Choice:
  `JsonLogger.unredactedSetupNotice`, which also ignores the level so
  `ORCH_LOG_LEVEL=error` cannot hide the token. Revert: delete the method and
  its call.
- **2026-12-12 08:00 CET: logged in directly after setup.** Options: redirect to
  login, or set the cookie. Choice: set the cookie (same helper as login) and
  open the home page. Reason: the request already proved the token and chose the
  password; a second login adds nothing. Revert: drop `setSessionCookie` in
  `SetupController.complete` and navigate to `/login`.
- **2026-12-12 08:15 CET: e2e covers the env-seeded path only (setup stays
  closed, no token printed).** Context: a full setup-path step needs a second
  stack or a second server on an empty database in the same compose project. A
  second server with the same instance id would run its own sandbox monitor.
  Choice: integration tests (real HTTP server, real Postgres) cover the setup
  path; a one-off manual run of the real compose stack in setup mode, driving
  the real UI in Chromium, is reported under Verification. Revert: n/a.

- **2026-12-12 09:33 CET: the web part moved into #36's per-feature structure.**
  Context: #36 replaced the central registry, mock API, shot list and fixtures
  index with per-feature `register.ts`, `shots.ts` and fixture contributions,
  and extensible mock state. Options: keep my edits in the shared files, or port
  them. Choice: port. The setup route, shot, mock routes and the `setupNeeded`
  mock option now live only in `features/auth/` and `test/fixtures/v2/auth/`,
  and the seven shared files are identical to `main`. The setup section of
  `apps/web/README.md` moved to `features/auth/README.md`, as #36 did for other
  features. Revert: n/a (follows `main`'s structure).

### 2026-12-12 09:53 CET — PR #35 (notifications backend): approval withdrawn after the review of its rebased head

- Context: #35 was approved without findings on `e57dbad`. The autopilot
  reviewed the rebased head `7f32a8e` again and that review found two
  problems the first one missed: auto-approved permission requests create
  "needs input" notifications and pushes, and push subscriptions survive a
  password reset.
- Options: (a) keep the first approval and treat the findings as
  follow-ups; (b) fix both before merging and review once more.
- Choice: (b). The worker fixes both test-first; round 3 (the last) runs on
  the fixed head. #35 goes back to the automatic review queue.
- Reason: the second finding lets a stolen session keep receiving
  notification contents after the owner resets the password.
- Note for the report: a clean first review is not proof; the same reviewer
  found these on a second pass.
- How to revert: not applicable.

### 2026-12-12 09:53 CET — Migration numbers swapped: usage (#40) takes 0008, notifications (#35) takes 0009

- Context: migrations must merge in increasing order. #35 held 0008 and #40
  (approved) 0009; #35 now needs a fix and a third review.
- Options: (a) #40 waits for #35; (b) swap the numbers.
- Choice: (b). #40 renames to `0008-usage` and merges first; #35 renames to
  `0009-notifications` in the push that carries its fixes.
- Reason: one more gate run for #40 (about ten minutes) against a wait of
  half an hour or more.
- How to revert: not applicable before merge.

### 2026-12-12 10:00 CET — Log batch 3 (#43): one wrong merge time, fixed without a second review round

- Context: the review found one error, which came from my ledger: the row
  of #36 said it merged at 09:30; it merged at 09:29:42 (I read the clock a
  few seconds after the merge). Everything else matched the squash commits.
- Choice: the worker changes that one character; I check the diff and merge
  without a second round, as for batch 2. From now on a merge time in the
  ledger is read from GitHub's `mergedAt`, not from the clock afterwards.
- How to revert: not applicable.

### 2026-12-12 10:03 CET — Web: the Info panel (E3) owns two shared session helpers, the Review panel (G2) reuses them

- Context: both panels need the session stream's `pull-request` and
  `reviews` frames and the session's events inside a side-panel tab. E3's
  worker added two small helpers in `apps/web/src/lib` and reported it.
- Choice: E3 owns them and merges first; G2 copies them from E3's branch and
  drops any equivalent of its own; G2's tab id is `review` so the Info
  panel's "View review details" link finds it.
- Reason: one edit to the shared session stream instead of two conflicting
  ones.
- How to revert: not applicable before merge.

### 2026-12-12 10:04 CET — Second load failure, in a test #31 just added: gate limit lowered to two, deflake task, workers not stopped

- Context: the batch trial of #31 + #39 failed at the unit tests on
  `apps/runner/test/turn-files.test.ts` ("bounds listed paths…"): the
  product's 2 s git snapshot deadline expired on the loaded machine, so the
  snapshot was null. The test passed in #31's own gate and trial minutes
  before; #31 was already merged (on its own passing trial) when this
  appeared. At 09:40 I wrote that a second load failure would make me stop
  the newest workers.
- Options: (a) stop the newest workers (Info panel, Review panel,
  notifications web, usage route); (b) lower the gate limit, fix the two
  fragile tests, start no new building task; (c) only re-run.
- Choice: (b). Heavy gate steps go from three to two at a time. The author
  of #31 (orchestrator-32, Codex) makes both timing-sensitive tests
  independent of machine speed in one small PR (task X5). The trial of #39
  runs again alone.
- Why not (a), against what I wrote at 09:40: three of the four newest
  workers have finished building (their PRs are open or approved), so
  stopping them would not lower the load; the load now comes from the gates
  of ten open pull requests, which the limit addresses directly. Six
  workers are still building, under the 8 asked for.
- Risk: main now carries a test that can fail on a loaded machine until X5
  lands; a failed gate on that test is re-run, never waived.
- How to revert: `with_slot` loop in `/tmp/orch-run/gate.sh`.

### 2026-12-12 10:10 CET — The orchestrator's trials get their own gate slot; #39 and #43 verified in one batch

- Context: with heavy gate steps limited to two at a time, the trial of
  the smoke test repair (#39) waited more than four minutes for a slot
  behind the workers' gates, with no fairness between waiters. Every merge
  unblocks several rebases, so trials are the critical path.
- Choice: the trial worktree has a dedicated slot (two worker steps plus one
  trial step at a time). I stopped the waiting trial (it had only run
  `install`: no test, no container) and the queued docs batch, checked that
  nothing of theirs was left, and started one batch trial of
  main + #39 + #43 with the browser steps.
- Reason: one run verifies both merges; the log batch (#43) is docs only
  and cannot change the browser result.
- How to revert: remove the `trial-wt` branch of `with_slot` in
  `/tmp/orch-run/gate.sh`.

### 2026-12-12 10:15 CET — Next wave: orchestrator views and Browser panel start on the protocol branch; settings and automations briefed

- Context: of the eleven workers started this morning, nine have their
  pull request open or in its gate; two are still building (GitHub sync,
  live browser). The fourth protocol PR (#37) is in its second round; the
  fifth (settings, automations, artifacts) is complete on a branch stacked
  on an older base.
- Choice: started F2 (web orchestrator views, Opus) and K2 (web Browser
  panel, Codex), both stacked on #37's branch, which contains the current
  web app. Asked the settings protocol worker to rebase onto #37's head;
  M1 (server settings), M2 (settings modal), O1 (server automations and
  artifacts) and O2 (their web pages) are briefed and start on that branch
  when it is rebased. The runner sides (orchestrator commands, review
  submit, scripts and environment, artifact tool) wait for the runner git
  PR (#38), which carries the local socket they reuse.
- Reason: web tasks only need the protocol's types; the remaining review
  changes of #37 concern redaction of worker text, not those types. The
  end-to-end lock, not the number of agents, now limits throughput (about
  eight to ten runs an hour), and web pull requests do not use it in their
  own gates.
- Risk: a two-level stack (#37, then the settings protocol, then M and O):
  a contract change in review costs each stacked worker a rebase.
- How to revert: stop orchestrator-50 and 51; nothing of theirs is on main.

### 2026-12-12 10:19 CET — The smoke test repair (#39) fails on the current main: not merged, sent back; #43 and #40 trialled without it

- Context: the batch trial of main `161a9b9` + #39 + #43 with the browser
  steps failed at "stop an active turn": the test waits for the text
  "Worked for … · cancelled", which is on screen in the failure screenshot
  but no longer matches its exact-text locator. Since the runner timeline
  PR (#31) the fake driver emits a plan, so every turn is drawn as a "rich"
  turn folded under an expandable summary row. #39 was written and
  approved on a base without #31.
- Options: (a) merge #39 anyway (it fixes the first stale step); (b) send
  it back to be adapted to the current main; (c) revert the browser test.
- Choice: (b). The browser check stays red on main until #39 lands; every
  merge until then says "browser smoke test not run".
- Also: the screenshot shows a plan step still spinning inside the
  cancelled turn. The worker must say, with evidence, whether that is a
  product bug (not fixed in #39 unless trivial).
- #43 (log batch 3) and #40 (usage route) were waiting behind #39 in the
  same batch: I stopped that batch while it was in `build` (no test
  container started), checked nothing was left, and started a batch trial
  of main + #43 + #40 so the tested tree is exactly what gets merged.
- Lesson: a PR that changes a test of the whole application must be
  trialled on the main of the moment, which is what caught this; two
  approvals on older bases did not.
- How to revert: not applicable.

### 2026-12-12 10:25 CET — PR #35 (notifications backend): decision after three review rounds

- Context: Claude reviewed #35 three times (0, 2, then 1 finding). Fixed
  along the way: auto-approved permission requests no longer leave a
  "needs input" notification or send a push; push subscriptions are removed
  with the sessions on a password reset. Last finding: the auto-approval
  filter trusts the approval mode stored in the attach command, which the
  gateway strips for a runner without the `approval_modes` capability, so
  that runner's real permission requests would raise no alert.
- Choice: fixed with a failing test first, then merged without a fourth
  round after the orchestrator reads the diff of the fix. It merges after
  the usage PR (#40, migration 0008) and keeps migration 0009.
- Left open (optional remarks, to list in the PR): `notification_receipts`
  is never pruned; `subscribe` answers 409 when another user owns the
  endpoint on a shared browser; the configured-mode lookup can walk a long
  session's event history inside the ingest lock.
- Not verified (from the PR): real push services, installed browser PWAs.
- How to revert: `git revert` of the squash commit; migration 0009 only
  adds tables.

### 2026-12-12 10:27 CET — Product bug found by the browser test: a cancelled turn's plan step stays "in progress" (task X6)

- Context: adapting the browser smoke test to the current main, its worker
  proved with a real run that after a turn is cancelled, the Plan card of
  that turn keeps a step with the working spinner, `aria-current="step"`
  and the announcement "In progress: …" while the session is Idle. The
  runner's last `plan.updated` leaves the step `in_progress` and nothing
  updates the plan after `turn.completed`. The web timeline (#24) and the
  runner events (#31) were each reviewed three times separately; neither
  review could see this, because the combination only exists on main.
- Options: (a) the runner emits a final plan update when a turn ends;
  (b) the web draws an unfinished step of an ended turn as not running;
  (c) both.
- Choice: (b), in a separate small PR with failing tests first (task X6,
  orchestrator-52, Opus). The protocol defines a plan as what the agent
  last sent, and a real agent cancelled mid-plan leaves the same state, so
  the display rule has to hold whatever the runner does. The smoke test PR
  (#39) stays confined to the test script and does not assert the bug.
- Not verified: the same class of problem for tool calls and background
  tasks of an ended turn (X6 must check and list).
- How to revert: `git revert` of X6's squash commit.

### 2026-12-12 10:29 CET — Settings and automations start on the rebased settings protocol branch

- Context: the settings protocol branch was rebased onto the fourth
  protocol PR's head (`f34f1ce`, gate and e2e passing), so it now contains
  projects, first-run setup and self-registering web features. Five workers
  were building (GitHub sync, live browser, orchestrator views, Browser
  panel, the plan-display fix).
- Choice: started M1 (server settings, Opus), M2 (settings modal, Opus) and
  O1 (server automations and artifacts, Codex), which makes eight. O2 (web
  automations and artifacts) starts when a slot frees. The runner sides of
  scripts, environment, command cues and the artifact tool are separate
  tasks, after the runner git PR (#38).
- Risk: the machine is loaded (27 on 14 cores); gates queue for two slots,
  so each takes longer. The flaky-test fix (#46) is the next priority merge.
- How to revert: stop orchestrator-53, 54 and 55; nothing of theirs is on
  main.

### 2026-12-12 10:37 CET — Load 34: the cause is test runs outside the gate; Vitest capped at three processes everywhere

- Context: after the gate limit (two heavy steps at a time) the load still
  rose to 34 on 14 cores, and a third unrelated test stalled in a worker's
  gate (the phone drawer test of the projects sidebar). Memory is not the
  cause (45 % free of 48 GiB). A process sample showed one worker's web test
  run, outside the gate, using about eleven cores: Vitest 5 starts one
  worker per core by default.
- Options: (a) stop workers; (b) cap Vitest's processes; (c) accept it.
- Choice: (b). The gate exports `VITEST_MAX_WORKERS=3` (checked in the
  installed Vitest 5.1.2, which reads that variable); every active worker
  was told to set it for test runs outside the gate; the shared rules carry
  it for new workers.
- Reason: it removes the cause without losing anyone's work. Eight workers
  are building, the top of the range asked for.
- To watch: if the load stays above about 20 after the running tests end,
  I stop starting tasks and let the merge queue drain.
- How to revert: remove the export from `/tmp/orch-run/gate.sh`.

### 2026-12-12 10:38 CET — My turn was interrupted ("Request interrupted by user"); the run continues

- Context: at about 10:37 the turn in which I sent the Vitest cap to the
  workers was cut with the marker "Request interrupted by user". Its last
  command had completed. The marker came with no instruction; the next thing
  I received was an automatic batch of worker reports. Nothing of mine was
  killed (the review automation was still running).
- Options: (a) stop the run and wait for the owner, as I did at 01:47;
  (b) continue.
- Choice: (b), said openly in the chat with "one message saying stop is
  enough". I did not try to decide who or what produced the marker.
- Reason: unlike the 01:47 notice, this one does not say to stop or to
  wait; the owner's last instructions are "keep going without waiting for
  me" and "make sure it never stops until it is done", given after the
  01:47 pause turned out not to be theirs and cost six hours.
- TO REVIEW FIRST: if the owner did press stop here, everything I did after
  10:37 was against their wish; the list is in PROGRESS.md and this file.
- How to revert: each merge after this entry is one squash commit.

### 2026-12-12 10:42 CET — The Review panel (#44) merges before the Info panel (#45), reversing the order set at 10:05

- Context: #44 was approved on its third round; #45, which owns the two
  shared web helpers, got five findings on its first. #44 carries copies of
  those helper files that are byte-identical to #45's (checked on both
  heads), so neither order creates a conflict.
- Choice: #44 merges first (plain gate trial on main + #46 + #44; the
  browser smoke test is still red on main, so it is not run). #45 stays the
  owner of the helpers and rebases afterwards.
- Reason: no reason to hold an approved PR behind one or two more review
  rounds of another.
- How to revert: `git revert` of #44's squash commit.

### 2026-12-12 10:59 CET — The browser smoke test is green on main again; web-touching merges are trialled with it from now on

- Context: #39 merged at `e257d7e` after a batch trial in which all 15
  browser steps passed on the exact tree of main + #39. The check was red on
  main from 09:25 (#28) to 10:58. Merged without it in that window: #28,
  #36, #34, #31, #43, #40, #46, #44 (the last two web or test changes).
- Choice: from this merge on, every pull request that touches `apps/web`,
  `scripts/e2e`, the runner's fake driver or anything the browser test
  drives is trialled with `--ui` (the API scenario plus the browser steps).
  The final verification of main includes `pnpm e2e:ui`.
- Note: this trial is itself a regression check of those eight merges: the
  browser steps pass on a main that contains all of them.
- How to revert: not applicable.

### 2026-12-12 11:05 CET — PR #45 (Info panel): decision after three review rounds

- Context: Codex reviewed the Info panel three times (5, 3, then 1
  finding). Last finding: with two accounts on the same driver, the panel
  can show the usage report of the other account.
- Choice: fixed with a failing test first, then merged without a fourth
  round after the orchestrator reads the diff of the fix. Trialled with the
  browser steps like every web pull request from now on.
- Not verified (from the PR): a real server with the pull request routes
  and frames (none on main yet), touch devices, screen readers.
- How to revert: `git revert` of the squash commit.

### 2026-12-12 11:06 CET — Fewer end-to-end runs by workers: once before review, then the merge trial covers the result

- Context: `scripts/e2e.sh` runs one at a time (the owner's rule) and takes
  four to seven minutes on the loaded machine; five runs were queued, among
  them the gate of the fourth protocol PR, on which seven stacked workers
  wait, and my own merge trial. Workers ran it on every push, although
  almost every pull request is behind main when it is ready, so the run
  that decides a merge is the trial on the merged tree.
- Options: (a) keep "e2e on every head"; (b) run two e2e at once (against
  the owner's rule: not considered further); (c) workers run it once before
  review, then only the plain gate (which keeps the integration tests),
  and the trial runs it on the exact merge result.
- Choice: (c). The rule the owner set is kept: no pull request touching the
  server, the runner, the protocol, images or compose merges without a
  passing e2e, now always on the merge result. A pull request whose head
  contains main and has not passed the e2e on that head gets a trial too.
- Risk: a review fix that breaks the e2e is found at the trial, later than
  before.
- How to revert: the paragraph in `/tmp/orch-run/worker-rules.md`.
