# Orchestrator

The web side of a project's orchestrator agent (docs/protocol.md
"Orchestrator agent"; SPEC.md "Sidebar", "Top bar", "Chat blocks";
V2OrchestratorHome.html, V2OrchestratorChat.html, V2Conversation.html,
V2MobileSession.html).

- **Page** `/projects/$projectId/orchestrator` (`OrchestratorPage`): reads
  `GET /api/projects/:id/orchestrator`. While the project has no
  orchestrator session it shows the home; once it has one, the page is that
  session's normal session page (its tab is titled after the role and
  carries the orchestrator badge). The page holds the project stream, which
  the sidebar shares. A 404 (a server without the orchestrator, or an
  unknown project) gets a message and a link; other errors a Retry. Once
  loaded, the home survives refreshes: a failed one keeps it, and one that
  finds a session while the home holds an unsent draft keeps it until that
  draft is sent; a read still on its way when a send succeeds is cancelled.
  When the project stream or the orchestrator's own stream shows it ended or
  gone (archived, deleted), the home is read again and comes back.
- **Home** (`OrchestratorHome`): "What do you want to work on?", the
  suggestions of the home DTO (a suggestion fills the composer, it never
  sends), and the composer with the agent, model, effort, approval mode and
  attachments. The agent starts as the first one the server can run, the
  scripted `fake` one only when it is the only one. Sending calls
  `POST /api/projects/:id/orchestrator` (which returns the existing session
  when there is one), then posts the prompt to that session. A prompt with
  files first waits for the session's runner (`waitForRunner`, cancelled
  with its check in flight when the home is left or after 3 minutes): the
  server
  takes attachments only once the runner announced `prompt.attachments`. An
  existing session is returned as it is: when its agent, model, effort or
  approval mode differ from the composer's, nothing is sent, the composer
  takes the session's settings and says so, and sending again accepts them. If
  the prompt fails, the home keeps the text and the files, and sending again
  reaches the same session. While a send is on its way, the draft (text,
  files, suggestions, settings) is locked.
- **Entry points**: the sidebar's project row draws its button once this
  route exists (features/projects). The top-bar action (`OrchestratorAction`)
  is the "Orchestrator" text button on the project's pages and its
  sessions, the tree icon in the active look on the orchestrator's own
  page; desktop only (the phone mockups reach it from the drawer). The 6px
  violet dot shows while an orchestrator session of the project starts,
  works or waits for the user: from the project stream on pages that hold
  it, from the list the sidebar polls on session pages.
- **Chat blocks** (`chat-block.tsx`, registered as `chatBlocks`):
  - "Spawned N agents" (`SpawnedAgents`): the protocol's `spawnGroups`, one
    row per worker with `spawnedWorkerStatus` of its session in the project
    stream (live), or of `GET /api/sessions/:id` asked once when the stream
    does not list it ("Archived", "Removed" after a 404, not live); the
    block forgets that answer when the worker comes back to the stream, so
    each absence gets its own lookup, folded or not. A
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
