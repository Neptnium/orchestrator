# Orchestrator

The web side of a project's orchestrator agent (docs/protocol.md
"Orchestrator agent"; SPEC.md "Sidebar", "Top bar", "Chat blocks";
V2OrchestratorHome.html, V2OrchestratorChat.html, V2Conversation.html,
V2MobileSession.html).

- **Page** `/projects/$projectId/orchestrator` (`OrchestratorPage`): reads
  `GET /api/projects/:id/orchestrator`. While the project has no
  orchestrator session it shows the home; once it has one, the page is that
  session's normal session page (its tab is titled after the role and
  carries the orchestrator badge). The chat keeps one SSE connection for
  the session. The sidebar, spawned workers and tool labels share the
  scoped project list, polled every five seconds. A 404 (a server without
  the orchestrator, or an unknown project) gets a message and a link; other
  errors a Retry. Once
  loaded, the home survives refreshes: a failed one keeps it, and one that
  finds a session while the home holds an unsent draft keeps it until that
  draft is sent; a read still on its way when a send succeeds is cancelled.
  The page refreshes the home when the session stream or the project list
  shows the orchestrator ended, was archived, or disappeared. While the
  session is outside the scoped list, the page also polls the home to catch
  deletion.
- **Home** (`OrchestratorHome`): "What do you want to work on?", the
  suggestions of the home DTO (a suggestion fills the composer, it never
  sends), and the composer with the agent, model, effort, approval mode and
  attachments. The composer starts with the project's orchestrator agent
  (`projectRoleAgent`, the Agents tab of the project settings: agent, model,
  effort, approval mode) and follows a change of it until the user picks
  another agent or mode, so the page shows the home only once the project
  is read too. The project is read again when the window regains the focus;
  the home opens no project stream (the chat that replaces it keeps one
  connection). Sending calls `POST /api/projects/:id/orchestrator` (which
  returns the existing session when there is one) with only what the user
  changed in the composer (the picker's agent, model and effort as one
  choice, the approval mode as another): the server takes the rest from the
  project's settings when it creates the session, so a change made in
  another tab or on another device is never sent stale. Then it posts the
  prompt to that session. On a new session, a prompt with files waits for
  the runner to announce `prompt.attachments` (`waitForRunner`, cancelled
  with its check in flight when the home is left or after 3 minutes).
  Sleeping sessions retain the capability and the prompt wakes the sandbox.
  The home compares the session's agent, model, effort and approval mode
  with the composer's after opening the session and after waiting for the
  runner. A mismatch keeps the draft and shows the session's settings in the
  composer for the user to confirm by sending again. If the prompt fails,
  the home keeps the text and the files, and sending again
  reaches the same session. While a send is on its way, the draft (text,
  files, suggestions, settings) is locked.
- **Entry points**: the sidebar's project row draws its button once this
  route exists (features/projects). The top-bar action (`OrchestratorAction`)
  is the "Orchestrator" text button on the project's pages and its
  sessions, the tree icon in the active look on the orchestrator's own
  page; desktop only (the phone mockups reach it from the drawer). The 6px
  violet dot shows while an orchestrator session of the project starts,
  works or waits for the user. On the orchestrator chat the top bar reads
  its session stream. Other pages use the project stream or scoped poll
  that supplies their sidebar.
- **Chat blocks** (`chat-block.tsx`, registered as `chatBlocks`):
  - "Spawned N agents" (`SpawnedAgents`): the protocol's `spawnGroups`, one
    row per worker with `spawnedWorkerStatus` from the polled project list.
    For a worker missing from the list, the row looks up `GET /api/sessions/:id`
    once ("Archived" or "Removed" after a 404). The block clears that answer
    when the worker reappears in the list, even when the block is folded. A
    worker whose start failed (its runner refused the first prompt,
    docs/protocol.md "Worker start") is a failed session: "Failed" in red.
    Starts expanded; stays in sight when its turn folds.
  - A prompt whose source is `orchestrator` (in a worker's chat): the
    orchestrator badge, its name linking to its chat, the message, the
    time; folded with "Show more" when long; stacked on phones.
  - A prompt whose source is `worker_waiting` (in the orchestrator's chat):
    a line with `promptSourceLabel` linking to the worker ("… needs your
    input", "… is waiting for instructions", "… failed", a failed start
    included).
  - Tool calls of the orchestrator's tools (`tool-labels.ts`): recognised
    by their title (`mcp__<server>__create_worker`, `<server>: …`) and
    labelled "Listed workers", "Created worker …", "Messaged …".

Fixtures: `test/fixtures/v2/orchestrator/` (mock option `orchestrator`:
`none`, `active`, `started`, `unavailable`, `failing`). Its sessions are
served by the mock API but are not in the shared project stream, so the
other features' sidebars stay as they were.
