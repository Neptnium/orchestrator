# Decisions: Unattended run, part 4

[Decision log index](../../DECISIONS.md)

### 2026-12-12 12:33 CET — PR #47 (sandbox git credentials and pull request creation): worker decisions

All on 2026-12-12 (Europe/Paris). Nobody could be asked; each entry says how to
revert.

1. **09:28, every credential is a token of its own.** Context: the provider's
   cache shares one token per repository and permission set, and the brief asks
   to decide. Options: share the cached token between sandboxes; pass
   `fresh: true` on every request (two requests at the same moment still share
   one, through the provider's in-flight map); a new `exclusive` option that
   touches neither the cache nor the in-flight request. Choice: `exclusive`.
   Reason: the safer option. A token leaked by one sandbox says nothing about
   another, and one can be revoked on the host without cutting the others off.
   The cost is one token request per credential request, which the per-session
   limit bounds; a runner keeps a credential for its hour, so it asks a few
   times an hour. What stopping a session means: issuance ends at once
   (`session_closed`, then `unauthorized`); the tokens it holds are not revoked
   and expire within the hour. With a shared token, revoking for one session
   would have revoked for all. Revert: remove `exclusive: true` in
   `GitCredentialsService.issue` (one line); requests then share the cache.
2. **09:28, the git host says which URLs are its own (`repositoryOf`,
   `ORCH_GITHUB_HOST`).** Context: the protocol compares the request's `repoUrl`
   with the session's, but nothing said the session's URL is on the git host. A
   session on `https://elsewhere.example/acme/widgets` would have been issued a
   GitHub token for `acme/widgets`, which git then sends to `elsewhere.example`.
   Options: take owner and name from any URL; let the provider decide. Choice:
   the provider, with the host from configuration (the fake GitHub listens on
   `127.0.0.1`, and an Enterprise Server can serve git on another host than its
   API, so the API URL alone does not say). Revert: none wanted.
3. **09:29, a missing App permission is `forbidden`.** Context: the protocol's
   `forbidden` includes "the git host refuses the permission", and the brief
   lists "no permission" among the errors to report clearly. GitHub answers 422
   to the token request, which the provider reported as `validation`:
   `host_unavailable` for a credential (retried for ever) and `rejected` for a
   pull request. Options: match GitHub's message; read the installation's own
   `permissions`. Choice: the second, before the token is asked; when the
   installation answer lists none, GitHub's refusal is reported as before. Three
   existing tests changed from `validation` to `forbidden`. Revert: remove the
   `lackingPermission` check in `GitHubInstallationTokens.issue`.
4. **09:31, the record is written first, in Postgres, and is the rate limit.**
   Options: count in server memory (lost at restart, one count per instance);
   insert after issuing (a crash in between leaves a token without a record, and
   two requests at once can pass the limit). Choice: a `pending` row inserted in
   the transaction that checks the limits, under a per-session advisory lock,
   then completed. A row left `pending` means the outcome is not known. No
   foreign key: the record outlives the session. Refused requests (`not_found`,
   `repository_mismatch`, `forbidden`, `rate_limited`) are logged and not
   stored, or a sandbox could fill the table. Revert: none wanted.
5. **09:31, 10 requests per session per 10 minutes.** Context: "rate limited per
   session", no number given. Every request that reaches the git host counts,
   whatever its outcome and operation. Options: per sandbox; a configuration
   variable; a lower number. Choice: constants in the service
   (`GIT_CREDENTIAL_RATE_LIMIT`, `GIT_CREDENTIAL_RATE_WINDOW_MS`). Reason: room
   for a burst of git commands before the first answer is cached, and a small
   bound on what a sandbox can make the server ask. A failed `fresh` request
   does not hold back the next one (the general limit bounds those). Revert:
   change the constants.
6. **09:33, authorization is answered before "not configured".** Order: runner
   token, session of that sandbox, `decideGitCredential`, then the git host. A
   server without a git host therefore answers `repository_mismatch` about
   another repository and `not_configured` about the session's own. Reason: the
   order of the protocol's rules, and a foreign sandbox learns nothing. Revert:
   move one block.
7. **09:33, a request that is not one answers a plain 400; a `repoUrl` that is
   not a repository URL is `repository_mismatch`.** Context: the protocol has no
   code for a malformed request, and this PR may not add one. A plain error
   counts as "no credential" for a runner. A URL `RepoUrlSchema` refuses cannot
   be the session's repository, and git asks its helper about every remote.
   Revert: tighten `RequestSchema` in the controller.
8. **09:40, "expiry and renewal" is tested by expiring the token on the fake
   host.** Context: the provider captures `Date.now` when the server starts, so
   a fake clock in the test process moves the fake GitHub and not the App JWTs.
   The server holds no sandbox token whose expiry it would act on. Choice: set
   the issued token as expired on the fake, check it is refused, ask again.
   Revert: none needed.
9. **09:44, both requests for a pull request are implemented here, with the link
   only.** Context: #27 assigns them to the sync, the brief of this task to this
   PR, and the sync "owns the pull-request tables". Options: read commits,
   checks and reviews here too (the sync's work twice, and it needs permissions
   the App may lack); answer what the opening call returned. Choice: the second,
   see "For the pull request sync". Revert: replace `openedPullRequestDetail` by
   the sync's reader.
10. **09:44, "no push yet" is asked of the git host.** Options: read GitHub's
    422 text ("head invalid"); trust `branch.pushed` events (a sandbox writes
    them); ask for the branch. Choice: `getBranch` before creating, one
    conditional GET with `contents: read`. Revert: remove the call; a missing
    branch then answers `rejected`.
11. **09:45, an agent's request is a job, answered once by the database.**
    Options: open the pull request inside the ingest (a network call under the
    session row lock); a table of requests; a unique index on the answers.
    Choice: a job enqueued with the event, and a partial unique index on
    `runner_commands (session_id, command->>'requestId')` for the two answer
    kinds. The user's link command is stored only when the link is new; for a
    session that ended, or whose runner does not announce `pull_requests`, the
    user's route opens and links the pull request and stores no command. Known
    limit: a job retried after a crash between opening and linking reports
    `detected` instead of `agent`. Revert: drop the index and use
    `CommandsService.enqueue`.
12. **09:45, `session_branches` is a table of its own, and only for the
    session's branch.** Options: columns on `sessions`; nothing beyond the
    events. Choice: a table, so what a sandbox reported is not mixed with what
    the server assigned (`sessions.branch`). A report about another branch stays
    an event. Revert: drop the table and `EventLogService.recordBranch`.
13. **09:46, a base branch the runner would refuse is left out of
    `session.attach`.** Context: a runner refuses a whole command whose field
    does not parse, and the command is then resent for ever. A project's default
    branch is chosen on the host and can be such a name. Choice: `baseBranch` is
    omitted then (the runner starts from the repository's default); a link or
    fail command is checked against `RunnerCommandSchema` before it is stored.
    Revert: none wanted.
14. **10:02, a wording in the docs was wrong and was corrected before the first
    push.** I had written that the server "keeps no copy" of an issued token.
    The redaction registry keeps the value in memory until a day after it
    expires. `docs/github.md`, `ARCHITECTURE.md` and the service's comment now
    say so.
15. **10:07, rebased onto `main` at `161a9b9` before the first push.** `main`
    had gained #21, #28, #31, #34 and #36. Conflicts: `db/database.ts` and
    `db/schema.ts` (both sides kept), `events/event-log.service.ts` (took
    `main`'s restructured ingest and re-applied the three additions),
    `test/projects-migration.int.test.ts` (`main` had made the same assertion
    robust; its version kept), `docs/protocol.md` (one sentence, combined).
16. **10:18, an agent's pull request requests are bounded (found in my own
    review, while the first gate ran).** Context: the credential route was
    limited per session, but each `pull_request.requested` event made the server
    ask the git host, without limit, and even from a runner that had not
    announced `pull_requests` (no answer was then stored, so nothing could be
    counted). A sandbox writes those events. The gate had passed its integration
    step and its end-to-end step was still waiting for the machine lock: I
    stopped it there, since its commit was superseded. Options: count the events
    (their `ts` is the sandbox's, so it can be backdated); a new table; count
    the answers already stored. Choice: handle a request only for a live session
    whose runner announced `pull_requests`, so every handled request has a
    stored answer, and count those answers on the database's clock: 10 in 10
    minutes, then `rate_limited`. The code `rate_limited` is documented as the
    git host's limit; it is the closest of the eight, and the message says which
    limit it is. Both rules were checked by removing them and seeing their test
    fail. Revert: make `PullRequestsService.admit` return true.
17. **10:33, rebased onto `main` at `5193d81` on the orchestrator's request, and
    the migration got its definitive name.** `main` had gained #40 (usage
    reports, migration `0008-usage`) and #43. Conflicts, both sides kept:
    `db/database.ts`, `db/schema.ts`, one import in
    `events/event-log.service.ts` (the ingest's new usage projection and the two
    branches of this PR merged cleanly), and the planned-routes table of
    `docs/protocol.md` (`main`'s table without the two routes this PR
    implements). `0092-git` became `0011-git` in its own commit; `0009` and
    `0010` are not created here. Pushed with `--force-with-lease`.
18. **11:02, tokens are redacted by their format too (review comment on
    `git-credentials.service.ts`).** Context: the reviewer pointed out that a
    token is registered for redaction only in the process that issued it; after
    a restart the sandbox can deliver buffered output that quotes it, while it
    is still valid. Real, and reproduced first: a test that gives the server two
    valid tokens it never saw issued found them verbatim in `session_events`.
    Options: store a digest of each issued token and look candidates up (the
    record would then hold something derived from a token); recognise the host's
    token format. Choice: the format, supplied by the provider
    (`credentialFormats`) and applied by the registry through the protocol's own
    schema-aware walk, by overriding the one method it rewrites text with (the
    protocol package is not edited). The format is `ghs_` and a run of token
    characters of any length: GitHub's changelog says the default form has been
    `ghs_<app id>_<JWT>`, about 520 characters, since 2026, and names redaction
    rules written for the 40 character form as a risk. Also closed: a command's
    rejection reason, and a pull request's title and description. It also
    removes a `seq_conflict`: an event stored redacted before a restart and
    resent after it was no longer the same event. Each part was checked by
    removing it and seeing a test fail. Not rebased: `main` had gained #39, #44
    and #46, no file in common. Revert: remove the `addFormat` loop in
    `createGitHostProvider`.
19. **11:14, a pull request request reserves its place before the git host is
    asked (review comment on `pull-requests.service.ts`).** Context: decision 16
    counted the answers already stored. The reviewer showed three faults, all
    reproduced first with a failing test each: an attempt that fails on the host
    and is retried left no answer, so the place stayed free; two workers could
    both take the last place; and the local `rate_limited` answers were counted,
    so a refusal named a time at which the agent was still refused. Options:
    keep counting answers and add a lock (fixes one of the three); a reservation
    written before the call. Choice: `session_pull_request_admissions`, one row
    per session and request id, inserted in one transaction under an advisory
    lock of the session, found again by a retry, and the only thing counted. It
    is the design of the credential route's limit (decision 4). Revert: none
    wanted.
20. **11:18 and 11:27, rebased twice more, both pushed with
    `--force-with-lease`.** Onto `b224995` (#35 notifications, with
    `0009-notifications`, #39, #44, #46, #48): GitHub reported a conflict. Kept
    both sides in `db/database.ts` (twice: the migration list, then the rename
    to `0011-git`), `events/event-log.service.ts` (two constructor parameters)
    and `server.ts` (imports). Then onto `d862129` (#38, the runner side of this
    protocol, and #41), without conflict and by choice: with #38 on `main` the
    end-to-end test runs the real runner against this server.
21. **11:26, the two new test files wait 30 s for a sandbox to start, not the
    harness's 10 s.** Context: one run of `git-credentials.int.test.ts`, right
    after the rebase onto `b224995`, failed three tests in a row with "Timed out
    waiting for committed sandbox start". The whole file took 80 s in that run
    against 20 s usually, so the machine was loaded for all of it. The same file
    then passed six times in a row unchanged, and each of the three tests passed
    alone. I looked for a cause in this PR and in what `main` had gained and
    found none: the sandbox monitor does not overlap its passes and does one
    query per pass, and the scheduled notifications job runs at minute 17, not
    then. These two files start about twenty sandboxes on one server, three
    times more than any other file. Choice: a longer wait in these two files
    only (a local helper; the shared harness is unchanged). Not established:
    that load was the only cause. Revert: use `waitForSandboxStart` again.

22. **11:57, register installation-token redaction at startup in every provider
    mode.** The second review reproduced the risk of a still-valid token
    reaching history after a restart with GitHub disabled. Options were a
    special case in the unconfigured provider or unconditional registration with
    the startup secret registry. Chose startup registration so format redaction
    is independent of issuance configuration. To revert, restore registration in
    the provider factory and remove the unconditional call.
23. **11:57, bind a pull request quota reservation to its admitted event.** Two
    events can share a request ID while the first job waits to retry. Options
    were deduplication at enqueue or storing the event sequence with the
    reservation. Chose the latter to enforce the distinction in the existing
    transactional quota check and preserve retries of the same event. To revert
    before merge, remove `event_seq` from the migration and schema, and restore
    reuse based on the request ID.
24. **11:57, match the head repository before choosing an existing pull
    request.** GitHub's filter matches an owner and branch and can return a
    same-owner fork. Options were changing the generic provider lookup or adding
    a same-repository check in the session service. Chose the service because
    other callers can use the general fork lookup. To revert, remove the owner
    and name filter from `findOpen`.
25. **12:00, rebase after #42 and #45 landed.** GitHub reported a merge
    conflict. Options were merging main or replaying the existing PR commits.
    Rebased onto `195be07604a884ec8de23c853a610f060ba59d5b`, retaining both job
    registrations, both migrations and the review schema. The branch fields go
    on #42's `createIn` attach command. The existing migration rename still
    produces `0011-git` immediately after `0010-reviews`. To revert locally, the
    pre-rebase review fixes are at `b4ba01a4c15dcc6ac7f3d7613b6d71c00c0ce363`.

### 2026-12-12 12:50 CET — PR #54 (board and overlay accessibility): worker decisions

- 2026-12-12 12:00 CET | UI-13 | PR #45 was open at task start. Applied Review
  fixes and excluded Info controls as requested. Info can be handled in a
  separate change.
- 2026-12-12 12:01 CET | UI-06 | Chose dismiss-and-resume over a focus trap so
  the two nonmodal popovers remain in the page’s sequential order. Reverting the
  Popover and dismissal changes restores the previous portal order.
- 2026-12-12 12:02 CET | UI-11/19 | Chose the 960 px actual-width threshold over
  a viewport breakpoint and an equal-width rail over horizontal stage scrolling.
  Reverting the BoardPage and MobileBoard layout changes restores the previous
  layouts.
- 2026-12-12 12:03 CET | UI-12/13/31 | Chose opt-in target sizing and a
  dedicated field stroke over global changes to compact controls and hairlines.
  Remove the affected call-site sizing and field token use to restore the
  previous dimensions and borders.
- 2026-12-12 12:03 CET | UI-14 | Chose bounded wrapping plus the existing row’s
  separate disclosure over making each row fully expanded or putting the whole
  row behind a second click. Revert the notification row disclosure and clamp
  changes to restore the original rows.
- 2026-12-12 12:03 CET | UI-18/20/21 | Reused the project list and menu for
  switching, and deferred launcher and sidebar additions that require
  destinations. Revert the phone title and menu changes to restore the static
  header.
- 2026-12-12 12:07 CET | UI-10 | Included the current total so successive
  arrivals with the same unread count still change the live text. Revert the
  announcement state and host status to restore badge-only updates.
- 2026-12-12 12:08 CET | Base update | Rebased before publishing to include the
  latest browser smoke expectations from main. The start-time Info scope
  decision still applies.

### 2026-12-12 12:51 CET — PR #37 (orchestrator and live browser protocol): worker decisions

All on 2026-12-12 (Europe/Paris). Nobody could be asked; each entry says how to
revert.

1. **08:30, the tools ask over the existing WebSocket, from the runner to the
   server.** Context: how a tool in the sandbox reaches the server. Options: an
   HTTP route with the runner token, as attachments and git credentials; an
   event and a command, as `pull_request.requested`; a request and response pair
   of frames, as the workspace RPC, in the other direction. Choice: the pair of
   frames. Reason: nothing secret travels, the bodies are small, the tool needs
   an answer to return, and reads should not write events. Revert: serve the
   same schemas on `POST /api/runner/sessions/:id/orchestrator`.
2. **08:32, a runner learns from `session.attach.role` that the server knows the
   tools.** Context: an older server closes the connection on a message type it
   does not know, and `welcome` says nothing about the server. Options: a
   capability list in `welcome`; a role on the attach command. Choice: the role,
   which the runner needs anyway to know which session gets the tools. Reason: a
   runner then sends `orchestrator.request` only where a newer server asked for
   it. The role decides which tools to offer, never what is allowed. Revert:
   none wanted.
3. **08:34, `not_found` for everything an orchestrator may not reach, and
   workers only.** Context: "only valid for workers of the same project and
   owner". Options: distinct codes (`forbidden` for another project); one code.
   Choice: one code, and a target must have the `worker` role, so an
   orchestrator cannot message or stop itself, another orchestrator or a
   reviewer. Reason: an agent learns nothing about what it may not see. Revert:
   change `decideOrchestratorTool`.
4. **08:35, requests that change something are idempotent by `requestId`.**
   Context: a request is not stored, and its answer can be lost after the server
   acted; every worker is a sandbox. Options: store requests as commands in the
   other direction; let the tool fail and the agent retry; an idempotence key.
   Choice: the key, kept at least 10 minutes. Cost: the server PR needs a table.
   Revert: drop the rule; a lost answer may then create a second worker.
5. **08:37, approval by tool, and a worker never freer than its orchestrator.**
   Context: an agent reports an MCP tool as kind `other`, which every mode but
   `auto_approve` asks about. With `decideApproval`, an orchestrator in "Auto"
   would ask before each of five workers, which the mockup does not show.
   Options: map the tools to kinds that give the wanted result (`edit` for
   creating), which mislabels them; a rule per tool. Choice:
   `ORCHESTRATOR_TOOL_MIN_APPROVAL_MODE` and `decideOrchestratorToolApproval`;
   stopping asks in "Auto" because it discards work. And
   `capWorkerApprovalMode`: without it an agent in "Approve for me" could create
   a worker in "Auto-approve". Revert: change the table; remove the cap in the
   server.
6. **08:38, one event per worker; the block is a fold and holds no state.**
   Context: "a spawn group with the child sessions and their status". Options:
   one event per group, which the runner cannot write before it knows the group
   is complete; one event per worker, grouped by a fold. Choice:
   `worker.spawned` and `spawnGroups`. The state of a row is read from the
   project stream (`spawnedWorkerStatus`), since it changes after the event and
   the log is append-only. Reason: no new stream, and the row says what the
   board card says. Limit: the stream lists the newest 500 sessions (#18), so a
   row for an older worker is read once and is not live. Revert: none wanted.
7. **08:39, a message of the orchestrator is a prompt with a source, not a new
   event.** Context: "author marked, so it is not confused with the user".
   Options: a new event type in the worker's log; the `source` of
   `user.message`. Choice: source `orchestrator`, also on the worker's first
   prompt. Reason: it is a prompt in every other respect (queue, turn, cancel),
   and the server can only reach a log a runner owns through a command. Cost: a
   runner cannot parse a source it does not know, hence `orchestrator.prompts`.
   Revert: none wanted.
8. **08:41, "a worker waits" is a prompt to the orchestrator, which wakes its
   agent.** Context: "the worker-is-waiting notification link". The user's
   notification exists (`needs_input`). Options: only link that notification
   from somewhere; a command that makes the runner write a line without a turn;
   a prompt with a source. Choice: source `worker_waiting` with `reason`
   (`needs_input`, `idle`, `failed`), the worker's title and `notificationId`.
   Reason: an orchestrator whose turn ended hears nothing otherwise, and could
   not do what the mockup's message promises ("je te préviens dès que l'un d'eux
   a besoin de toi"). Cost: each notice is a turn of the orchestrator; the rules
   limit them to one per change and per worker. Revert: stop sending them in the
   server; the kind can stay.
9. **08:42, suggestions are static, and travel in the response.** Context:
   static per project or derived. Choice: the four of the mockup for every
   project (`DEFAULT_ORCHESTRATOR_SUGGESTIONS`), returned by the server. Reason:
   derived ones need the server to read the repository before the home shows; in
   the response, a project's own list can come with project settings without a
   new contract. Revert: none needed.
10. **08:43, the home creates nothing; one live orchestrator per project and
    user.** Context: the route to get or create the session. Options: create on
    `GET`; a `GET` that may answer null and a `POST` that creates. Choice: both
    routes. Reason: opening the view must not start a sandbox. An orchestrator
    that ended is an ordinary past session; the next `POST` creates a new one.
    Revert: none needed.
11. **08:44, `read_worker_output` is text folded from stored events.** Options:
    return raw events; return the last assistant message only; a fold. Choice:
    `recentWorkerOutput`: prompts, the agent's text, tool titles, waiting
    permission requests and errors, newest first within a budget, each long text
    keeping its end. Reason: tool outputs are long and the agent can ask the
    worker; stored events are already redacted. Revert: change the fold.
12. **08:45, limits.** 16 workers alive per orchestrator session (the mockup
    shows ten in a project; a server may enforce fewer), 20,000 characters per
    message (a prompt), 200 workers listed, 50,000 characters of output, 8
    requests at once, 30 s. Revert: change the constants.
13. **08:46, frames travel on the existing runner connection, as binary
    frames.** Context: the brief asks to choose and to justify with the
    frame-size planning and backpressure rules. Options: a second connection per
    sandbox; binary frames on the existing one. Choice: the existing one.
    Reason: a frame with its prefix and metadata stays under the size runners
    plan frames by (1 MiB); frames stop at 256 KiB in the socket's buffer while
    events pause at 4 MiB, so frames yield first and delay an event by half a
    planned frame at most; a second connection needs its own authentication,
    reconnection and place in the writer fence, and could land on another server
    instance. Revert: open a second WebSocket and send the same frames on it.
14. **08:47, a frame is a 4-byte prefix, JSON metadata and the picture.**
    Options: a fixed binary header with every field; a small prefix and JSON.
    Choice: kind, version, a 16-bit length, then `BrowserFrameMeta` as JSON.
    Reason: the address and the title have no fixed length anyway, the metadata
    is checked by a schema like everything else, optional fields can be added,
    and the server forwards the same bytes to viewers. Revert: a new layout
    version (the second byte).
15. **08:48, the server relays to the web app over a WebSocket.** Options:
    server-sent events; a WebSocket. Choice: a WebSocket. Reason: pictures are
    binary (base64 costs a third more), and the server needs each viewer's send
    buffer to drop frames for a slow one. Cost: a reverse proxy must forward the
    upgrade, and the server must check `Origin` itself. Revert: none wanted.
16. **08:49, commands and stream control are requests, not stored commands.**
    Options: runner commands in `runner_commands`, resent until acked; a request
    and response pair. Choice: the pair (`browser.request`). Reason: a "Back"
    delivered after a reconnection is wrong, the panel needs the error at once,
    and a stored `screencast_start` would start a stream nobody watches. No
    lease on a stream: it ends with its `stop`, its connection or its session.
    Revert: add a lease constant and renew the start.
17. **08:50, four state events; the address is plain text.** Context: a redacted
    event must stay valid, so no checked URL in a payload. Choice: `url` is
    bounded text; `browser.navigated` at most once a second; one
    `browser.agent_browsing` event with a boolean rather than two types.
    `navigate` opens the browser when there is none, so the URL bar works on an
    idle session. Revert: none needed.
18. **08:51, no "take control", no click, no new tab, no element picker.**
    Context: the brief lists take control "if the mockup shows it". The mockup
    shows the indicator "Agent is browsing · following clicks" and no such
    control. It does show "New tab" and "Pick an element for the agent", which
    the brief does not list. Choice: none of them. Reason: each needs input
    events or a notion of tab in every contract here. Listed as follow-ups.
    Revert: add operations to `BrowserCommandSchema` behind a new capability.
19. **08:52, a user opens `http` and `https` only, on any host.** Options: any
    URL the browser accepts; web pages only. Choice: web pages, without
    credentials (the address ends up in an event), whitespace, control
    characters or backslashes. Any host, `localhost` included: the request runs
    in the sandbox's browser with the reach the agent already has, and the
    server never fetches it. `normalizeBrowserUrlInput` exists because the
    mockup shows an address without scheme. Revert: widen `BROWSER_URL_SCHEMES`.
20. **08:53, frame limits.** 512 KiB per picture, 10 a second, 4 viewers per
    session, 16 KiB of metadata. Not measured against a real browser (see "Not
    verified"). Revert: change the constants.
21. **08:55, role labels are not the product name.** Context: the chat author
    "Orchestrator" is spelled like the product's working name, which lives in
    `naming.ts` only. Choice: `SESSION_ROLE_LABELS`, with the remark
    `AGENT_DRIVER_LABELS` has: role names never change with a rename. Revert:
    none needed.
22. **09:00, events of a browser that is not open are ignored.** Context: found
    while reviewing the fold. A `browser.navigated` after `browser.closed` (a
    coalesced one written late) would have shown a page that is gone. Choice:
    the fold ignores it, and the docs forbid it. Revert: none wanted.
23. **09:10, the worker limit refuses when it cannot be read, and the protocol's
    number is a ceiling.** Context: found while rereading, before any review.
    `decideOrchestratorTool` compared with `>=`, so a limit that is `NaN` (a
    mistyped setting read as a number) allowed workers without limit;
    `recentWorkerOutput` with a `NaN` budget returned everything uncut. Options:
    leave it to callers to validate; make the functions refuse. Choice: the
    comparison allows only when the count is below the limit, the limit a server
    passes is capped at `MAX_ORCHESTRATOR_LIVE_WORKERS` (the docs already said
    "a server may enforce fewer"), and a `NaN` budget returns nothing. Three
    tests that fail on the previous code. Revert: none wanted; raise the
    constant to allow more workers.
24. **08:27 to 10:06, stacking base.** The branch of #27 was rewritten twice
    while this work went on: stacking base `eeb350f`, then `7e8d485`, then
    `b93b7ca`, its final head. After #27 merged (squash `b5f217e`),
    `git rebase --onto origin/main b93b7ca` put the commits on `main`
    (`be06442`) without conflict: the protocol package and `docs/protocol.md`
    were identical between that base and `main`. `main` then gained #18 (server
    projects and project stream, which also edits `docs/protocol.md`) while the
    gate ran; a second rebase onto `a2aeae2` was clean too, and a third commit
    corrects one sentence that #18 made inaccurate (see decision 6). With the
    review fixes, three more rebases, onto `393e7aa` (#21, #28, #36), `c237aba`
    (#34) and `161a9b9` (#31), were clean as well.
25. **09:37, a worker's output is redacted after its chunks are joined (review
    of #37).** Context: the reviewer showed that stored events are redacted one
    at a time, so a secret that spans two chunks of one assistant message is in
    neither; `recentWorkerOutput` joined them and rebuilt it, and
    `read_worker_output` handed it to the orchestrator's sandbox, which holds
    less than a worker. Reproduced on the previous build with a token split over
    two chunks. Options: document that the server must redact the answer; make
    the fold do it. Choice: the fold takes the secret registry as a required
    argument, joins first, redacts next and cuts last. Two cases of the same
    kind, found while fixing: a prompt queued while the agent writes separates
    two runs of one message, and both halves would be returned apart, so such a
    message is returned whole at its first run; and when the fold is given the
    end of a log, the first run of text may have lost its first chunks (it was
    left out at first; since decision 28 it is kept, with a beginning that is
    the end of a secret replaced). Limit: the redactor only knows what it holds
    (the server's registry has no runner token, and forgets issued tokens at a
    restart). Revert: none wanted.
26. **09:44, an orchestrator that is stopping changes nothing (review of #37).**
    Context: the reviewer pointed out that "Stop" commits `stopping` and queues
    the detach while the runner is still attached, and `decideOrchestratorTool`
    served every tool until a terminal status: an agent could start a new
    sandbox after the user asked to stop it. Reproduced on the previous build.
    Options: refuse everything while stopping; refuse what changes something.
    Choice: `create_worker`, `message_worker` and `stop_worker`
    (`ORCHESTRATOR_MUTATING_TOOL_OPS`) answer `session_closed`; reading stays
    allowed. A request whose outcome is stored is answered from it before the
    rule, as the reviewer asked: replaying an answer changes nothing. Revert:
    none wanted.
27. **09:45, the fold sees missing events by itself; no flag (review of #37).**
    Context: the reviewer showed that `recentWorkerOutput`, given the last 2,000
    events, answered `truncated: false` when they folded to a few entries, and
    proposed a flag. Options: a flag the caller sets; let the fold see it.
    Choice: the fold. A log's `seq` starts at 1 and has no gaps, so events
    missing before the first one given, or between two, are visible in the
    input; `truncated` is then true. Reason: a flag can be forgotten or wrong,
    and the same detection was already needed for decision 25. With it, two more
    leaks of that kind are closed: text is not joined across missing events, and
    the run the agent may still be writing loses an ending that is the start of
    a secret (`redactPartialTail`), since read in the middle of a message the
    output could end with all but the last characters of a token. Cost: the
    server must pass consecutive, unfiltered events. Revert: none wanted.
28. **10:04, the text of a turn is redacted as a whole, also when it was cut
    short (review of #37, second round).** Context: the reviewer showed two more
    ways for parts of a secret to pass. A prompt queued while a token is still
    being streamed splits a message, the joined text ends in a part of the
    secret, and the exact comparison of decision 25 kept the runs apart; and a
    turn that was cancelled or failed lost the treatment of unfinished text.
    Both reproduced on the pushed build. Options: patch the comparison and the
    two stop reasons; rebuild the rule on its right unit. Choice: the second.
    The unit is the text of a turn, across message ids (the Claude driver starts
    a new one when a tool call first appears, so the comparison no longer
    depends on message ids). Its last run is treated as possibly cut in the
    middle of a secret unless the agent ended the turn itself. Its first run
    after missing events is treated as possibly begun in them, with a new
    `SecretRedactor.redactPartialHead`, and is no longer dropped. The runs are
    redacted joined and apart with those treatments, and go out as one entry
    when the two differ. Cost: `ServerSecrets` needs a `redactPartialHead`
    (server PR). Limit: a part of a secret shorter than four characters is not
    recognised at an end. Revert: none wanted.
29. **10:14, a worker's text leaves its sandbox only when its runner redacted it
    as a stream (review of #37, second round).** Context: I had documented as a
    limit that the server's registry only knows the tokens it issued since it
    started. The reviewer showed it is a hole: after a restart, a still-valid
    push token stored in two chunks is joined by `read_worker_output` and
    returned to an orchestrator that only has read access. Reproduced with an
    empty registry. Options: keep the server's redaction and the documented
    limit; persist issued tokens in the server; require the redaction where the
    secret is always known, in the worker's runner, and export nothing without
    it. Choice: the third, as the reviewer asked. A capability,
    `redaction.stream`, with its rule in the protocol package (`SecretStream`,
    `splitPartialTail`: hold back the end of a chunk while it could be the start
    of a secret, even one character). `recentWorkerOutput` returns the
    `assistant` entries only when the server says the guarantee holds for every
    event passed, and says `textOmitted` otherwise. Persisting tokens was
    rejected: a credential must not be written to Postgres. Consequence: the
    current runner does not announce the capability, so the tool returns no text
    of the agent until a runner does. Limit: a stream sees one text; a secret an
    agent writes in parts is not one value anywhere. Revert: pass
    `streamRedacted: true` always, which brings the hole back.

30. **2026-12-12 11:56 CET. Preserve matching state across tool events and
    synthetic message IDs.** The Claude adapter can change its fallback message
    ID at a tool call. Using `end()` there leaked both fragments when an export
    was folded with an empty server registry. We considered withholding the
    capability for every such boundary or preserving state across boundaries. We
    chose the latter for ordered writers, with capability withheld whenever
    writers cannot be tracked. `pause()` masks every pending prefix, even one
    character. This can hide harmless text that shares a prefix with a
    registered secret. The safe fallback is to stop advertising
    `redaction.stream` and withhold exports while changing the buffering
    strategy.
31. **2026-12-12 11:57 CET. Require positive launch capability and surface
    rejected initial prompts.** An older runner could reject the initial prompt
    after provisioning, leaving an idle worker and an occupied slot. We
    considered relying solely on a visible failure after provisioning or
    refusing unsupported launches up front. We chose preflight refusal with
    `unsupported` for missing or unknown launch support, plus a terminal
    failed-start transition as the backstop for announcement mismatches and
    initial-command rejection. This prevents a known-incompatible launch and
    releases capacity if launch evidence proves wrong. To revert preflight
    safely, retain the failed-start transition, cleanup and parent notice before
    allowing uncertain launches.

32. **2026-12-12 12:20 CET. Give only hosted lint a 4 GiB heap.** Hosted lint
    passed in 76 seconds on base `195be076`. It failed twice on `c9e3466` with
    exit 134 near a 2 GiB V8 heap ceiling. The retry reported 2021.1 MB used in
    a 2046.7 MB heap before exhaustion. Local lint passed with Node 24.24.0 and
    a 2 GiB cap on macOS. We chose a separate workflow commit to give lint 4 GiB
    on the hosted runner. The setting is scoped to the lint step. Future
    protocol growth may require revisiting the budget. Revert by removing that
    step's `NODE_OPTIONS` after hosted lint fits under its default heap again.

33. **2026-12-12 12:34 CET. Keep implemented and planned routes after #47.** PR
    #47 moved the git-credential and pull-request creation routes into the
    implemented routes table. PR #37 added its planned routes to the same part
    of the document. We kept both updates in their respective tables. If the
    planned contracts are withdrawn, remove their four rows and preserve #47’s
    implemented routes.

### 2026-12-12 13:02 CET — PR #50 (built-in review runner): worker decisions

All on 2026-12-12 (Europe/Paris).

<!-- prettier-ignore -->
1. **11:20, a review turn is recognized by its prompt source, and a session with
   a branch is refused.**
   - Context: the runner is given no session role (see "Protocol gaps").
   - Options: wait for a protocol change; infer a reviewer from "no branch"; use
     the prompt source.
   - Choice: the turn of a `review_request` prompt is a review turn, and a
     session with a branch never runs one.
   - Reason: the server sends that source only to reviewer sessions, and a
     reviewer never has a branch.
   - Revert: check `role` once `session.attach` carries it.
2. **11:22, the review is a JSON document from a file or standard input, never
   flags.**
   - Options: flags (`--comment path:line:severity:body` breaks on colons and
     quoting); a JSON file; standard input.
   - Choice: `--file <path>`, with `-` for standard input; `--file` is required.
   - Reason: agents write JSON reliably, a heredoc needs no file, and requiring
     `--file` means the command never hangs reading a terminal or an open pipe.
   - Revert: add flags beside `--file`.
3. **11:24, the runner validates; the command only relays.**
   - Context: the brief says "validates them with the protocol's schemas and
     limits before sending".
   - Options: validate in the command (zod in `tools.mjs`, from about 10 KB to
     hundreds of KB); validate in the runner.
   - Choice: the runner validates before it writes the event, and the command
     stays dependency-free.
   - Reason: the socket is open to every process of the sandbox, so only the
     runner's checks count, and a second copy in the client could disagree with
     them.
   - The usage text quotes the limits, with a test that they equal the
     protocol's constants.
   - Revert: bundle the protocol's schemas into the command too.
4. **11:26, comment locations are checked against the commit, not the working
   tree.**
   - Choice: `git cat-file` on `<headCommit>:<path>`. The path must be a file
     (blob), and the line at most its line count.
   - Reason: the agent may change or check out other files meanwhile; the review
     is about the pinned commit.
   - Consequence: a comment on a file the pull request deletes is refused.
   - Revert: `checkCommentLocations`.
5. **11:28, the checkout is forced and cleans untracked files, but keeps ignored
   ones.**
   - Choice: `checkout --force --detach` then `git clean -ffd`, without `-x`.
   - Reason: "left clean of earlier review checkouts" while keeping installed
     dependencies.
   - Revert: add `-x`.
6. **11:30, a checkout failure ends the turn before the agent runs.**
   - Choice: a non-fatal `agent.error` with code `review_checkout_failed`, and
     `turn.completed` with `error`.
   - Reason: a review of the wrong tree would be worse than none, and the server
     fails a run whose turn completes without a submission.
   - Revert: run the agent anyway.
7. **11:32, submitted turns come from the log, without a checkpoint field.**
   - Choice: `reviewSubmittedTurnIds` in the store's log summary, kept current
     on live appends; not in the compaction checkpoint.
   - Reason: a turn never outlives its process (a restart closes it with
     `runner_restarted`), so only the current process's turns matter. A restart
     test shows one event and a refused submission afterwards.
   - Revert: add the field to the checkpoint.
8. **11:34, drivers get the prompt's source.**
   - Choice: `TurnContext.source` (optional).
   - Reason: the fake driver recognizes a review turn by it, not by a marker in
     the text; the server's prompt is free text. Real drivers ignore it.
   - Revert: drop the field and use a marker.
9. **11:36, zod reports some checks only once others pass.**
   - Context: a path's format and an unknown key are not reported while the same
     object has other errors.
   - Choice: the usage text says the problems found are listed, and each check
     has its own test.
10. **11:38, no e2e step.**
    - Context: the isolated stack cannot create a reviewer session or send a
      `review_request` prompt until the server side (#42) is on `main`.
    - Choice: the runner tests cover the flow against the HTTPS git host. The
      browser smoke test (`--ui`) runs the fake driver, whose default script is
      unchanged.

11. **11:54, the reviewed change comes with its history (review comment on
    `review-checkout.ts`).**
    - Context: the commit was fetched one commit deep into a shallow clone, so
      the agent had the right tree but no merge base with the default branch.
      `git diff origin/main...HEAD` failed, and `git show` showed the whole
      tree.
    - Real.
    - Options: unshallow the whole clone (can be large); deepen until a merge
      base exists.
    - Choice: fetch the commit 50 deep, then deepen it and `origin/HEAD` by 50
      commits, up to 4 times, then fetch their whole history. Unrelated
      histories go on without a merge base. The whole checkout has a 5-minute
      deadline.
    - Reproduced first: a 61-commit pull request with `main` moved on made the
      diff exit 128.
    - Revert: `deepenToMergeBase`.

12. **12:01, comment paths are looked up exactly (review comment on
    `review-document.ts`).**
    - Context: parsing `git cat-file --batch-check` text let a missing path
      containing ` blob ` pass, and a path with a newline (valid in a workspace
      path) shifted the answers.
    - Real.
    - Choice:
      `git --literal-pathspecs ls-tree -z --full-tree <commit> -- <paths…>`,
      whose NUL-separated records with exact paths are matched by name.
    - Reproduced first: a unit test with those names.
13. **12:01, a byte budget for review submissions (review comment on
    `submit-review.ts`).**
    - Context: valid reviews can exceed 1 MiB (90 comments of 4,000 CJK
      characters), which standard input cut and the socket refused.
    - Real.
    - Choice: `MAX_REVIEW_DOCUMENT_BYTES` (about 5.4 MB, the largest valid
      review with the most JSON escaping), a socket line cap of twice that, and
      an explicit exit 2 beyond it, never a cut.
    - Reproduced first: the real command failed by file and by stdin.
14. **12:01, the fake reviewer reads git blobs, not the checkout (review comment
    on `fake-reviewer.ts`).**
    - Context: a tracked symbolic link named `README.md` made it read and print
      a file outside the repository.
    - Real.
    - Choice: pick a regular file (mode 100644 or 100755) of the reviewed
      commit, and read it with `git cat-file blob`, at most 1 MiB and showing
      2,000 characters.
    - Reproduced first: the link target's marker reached the events.

15. **12:17, a review must fit the event delivery budget (review comment on
    `review-turns.ts`).**
    - Context: a review within the protocol's limits can make a
      `review.submitted` event larger than the server's chunk limit when
      `ORCH_RUNNER_CHUNK_MAX_BYTES` is lowered. The tool reported success for an
      event the server would never acknowledge.
    - Real.
    - Choice: measure the redacted payload against the session's event budget
      (`eventPayloadBytes`, as for driver events and file summaries) before
      appending, and refuse with exit 2 and a message to shorten and retry. The
      turn stays open.
    - Reproduced first: with `chunkMaxBytes` at 1 MiB the large review was
      accepted.
    - Revert: remove the check in `ReviewTurns.submit`.

16. **12:20, comment lines are counted from a stream (review comment on
    `review-document.ts`).**
    - Context: a valid line-1 comment on a tracked file larger than 16 MiB made
      `git cat-file blob` hit `runGit`'s output cap, and the whole review
      failed.
    - Real.
    - Choice: an `onStdout` option of `runGit` (stream to a consumer; stop git
      once it read enough), and lines counted per blob only up to the furthest
      line a comment names.
    - Reproduced first: line 1 of a 17 MiB file failed.
    - Revert: buffer the blob again.

17. **12:30, a review must also fit one line of the event log (review comment on
    `session-runtime.ts`).**
    - Context: the event log's byte limit (`ORCH_RUNNER_EVENT_LOG_MAX_BYTES`) is
      independent of the chunk limit. A review that passed the delivery check
      but was larger than the log limit made `append` throw, and `emit` stopped
      the runtime mid-turn.
    - Real.
    - Choice: the budget is the smaller of the delivery budget and
      `maxLogBytes - 1024`, leaving room for the line's envelope; the store
      exposes `maxLogBytes` read-only. The oversized review is refused with exit
      2, and the turn goes on.
    - Reproduced first: with `eventLogMaxBytes` at 1 MiB the review failed with
      a storage failure.

18. **12:32, rebased onto `main` on the orchestrator's request.**
    - Context: `main` gained #42 (server reviews), #45 (Info panel) and #51
      (timeline stop task); #47 (git credentials) was not merged yet.
    - The rebase was clean, with no conflict: none of them touches
      `apps/runner`.
    - Pushed with `--force-with-lease`. Commits since `095c680`: decision 17
      (`fix(runner): a review must also fit one line of the event log`), plus
      the rebase of all six commits.
    - At 12:38, rebased once more: #47 (server git credentials) and #53 (docs)
      landed right after, and the orchestrator asked for #47 when available.
      Clean, with no file in common. The gate on the first rebased head
      `b0bffb3` had passed
      (`GATE PASS sha=b0bffb32e3b50b3ff840594d70e3a10f89d39075 e2e=no`).

### 2026-12-12 13:13 CET — PR #52 (phone composer and accessibility): worker decisions

- 2026-12-12 11:54 CET · For UI-01, considered changing the app-wide viewport
  metadata or fitting the session page to `visualViewport`. The session wrapper
  covers viewport shrink and pan on phones and keeps layout changes local to
  sessions. Revert by removing the wrapper and its viewport listeners.
- 2026-12-12 11:55 CET · For UI-30, considered a fixed cap or a
  viewport-relative cap. The viewport-relative cap leaves room for the draft and
  controls on a short screen. The 176 px ceiling limits the list on tall phones.
  Revert by removing the mobile overflow and sizing classes.
- 2026-12-12 11:55 CET · For UI-09, considered wrapping the echoed query or
  using a short no-results message. The short message keeps the compact picker
  usable even for pasted text much longer than the reproduced input. Revert by
  restoring the query interpolation in the empty-state copy.
- 2026-12-12 11:56 CET · For UI-15, considered live regions on each control or a
  single composer region. One region groups simultaneous transitions and leaves
  existing progressbars and alerts in place. Revert by removing the
  ComposerStatus slot.
- 2026-12-12 11:57 CET · For UI-32, used smaller negative margins than the
  isolated mockup so consecutive tool rows retain separate touch areas. Revert
  by removing the timeline's mobile spacing and tool-size overrides.
- 2026-12-12 12:00 CET · Main advanced during implementation and both branches
  changed the session layout. Rebased onto `195be076` and retained the Info
  panel event context, including its mobile sheet. The original implementation
  commit was `adebff99`.

- 2026-12-12 12:08 CET · The combined task/attachment stress check exposed a
  second overflow. Considered tighter per-strip caps or one shared layout
  budget. Grouped the three auxiliary strips so the composer frame reserves its
  space first. Revert by reverting the follow-up commit `eeedb8b2`.

- 2026-12-12 12:25 CET · GitHub reported a conflict after the timeline Stop task
  action and announcements merged. Stopped the queued end-to-end wait on
  `4ed1dfb8` and rebased both composer commits onto `ec061785`. Kept the new
  task controls and timeline replay context, and rechecked the combined stress
  case with stoppable tasks.

- 2026-12-12 12:38 CET · Rebased the requested follow-up onto `b475a8ad`. The
  current base applied cleanly.
- 2026-12-12 12:39 CET · For scroll following, considered passing the visual
  viewport height or observing the chat scroller. Observing its actual size also
  covers layout changes from growing composer content while preserving a
  reader's position. Revert by removing that observer.
- 2026-12-12 12:39 CET · For queue announcements, considered restricting them to
  local actions or using the existing replay boundary. The boundary preserves
  live updates from other clients. Fold the historical queue at that boundary so
  the last replay batch can also contain live events. Revert by removing the
  composer replay cutoff and baseline.

- 2026-12-12 12:54 CET · Resolved conflicts with the newly merged shared input
  contrast change. Kept the high-contrast field borders from main alongside the
  36 px picker variant and bare textarea focus outline. Rechecked the affected
  primitive consumers and both review regressions.

### 2026-12-12 13:48 CET — PR #57 (orchestrator runner tools and stream redaction): worker decisions

- **2026-12-12 13:08 CET.** The protocol allows sandbox tools and the brief
  specifies shell commands. Chose wrapper names matching protocol operations in
  a role-specific directory over installing them on every session's PATH. This
  reuses the tool socket and installer while making the role boundary visible.
  Revert by removing that directory from the orchestrator PATH and withdrawing
  `orchestrator.tools`.
- **2026-12-12 13:08 CET.** A disconnected mutation may have succeeded. Chose
  caller-visible stable request IDs and explicit same-ID retries over automatic
  reconnect retries. This keeps the server responsible for replay and gives the
  caller control over retry timing. Revert the CLI retry option alongside the
  request transport.
- **2026-12-12 13:08 CET.** Message IDs can change inside a logical writer.
  Chose turn-local writer state over message-local redaction, with Codex
  supplying distinct writer identities and ACP using its ordered sequence. If a
  built-in adapter's ordering contract changes, withdraw `redaction.stream`
  until the runner can identify its writers.
- **2026-12-12 13:08 CET.** The server task branch contains the request handler
  and `main` lacks it. Chose the real Unix and WebSocket path against the
  runner's fake server over adding a Compose scenario which needs the server PR.
  Move that scenario to the full stack once the server support lands.

### 2026-12-12 14:00 CET — PR #58 (project orchestrator backend): worker decisions

Times are Europe/Paris, 2026-12-12.

<!-- prettier-ignore -->
1. **09:23, then 10:15, stacking base.** Context: at 09:23 the protocol
   branch (`07c01ce`) was cut before #18 (projects, session metadata,
   project stream) landed on `main`, and this task needs both. Options:
   reset to the protocol branch alone (loses the projects module);
   cherry-pick the protocol commits on `main`; merge `main` into the
   protocol head. Choice: the merge, stacking base `a5341a26`. At 10:15 the
   protocol branch had been rebased on `main` and changed by its review:
   `git rebase --onto origin/ao/orchestrator-browser/p4-… a5341a26` moved
   this branch onto it. **Stacking base at 10:15: `87a9404`.** Two conflicts
   with #34, both "each side added a line" (`database.ts`, the README).
   Revert: `git rebase --onto origin/main 87a9404` once #37 is on `main`.
2. **09:35, one orchestrator per project.** Options: a pointer table
   (`project_id → session_id`); a unique partial index on `sessions`.
   Choice: the index, over `(project_id, owner_id)` where the role is
   `orchestrator`, not archived, status not terminal. Reason: it is exactly
   the protocol's definition, so it cannot drift from it, and it also covers
   `POST /api/sessions` and unarchiving. Consequence: the migration archives
   older duplicates. Revert: drop the index (the `down` migration).
3. **09:36, worker creation.** Options: let the orchestrator module own the
   transaction and insert sessions itself; pass an external transaction to
   `SessionsService.create`; add two hooks to it. Choice: `before` and
   `after` hooks. Reason: every session rule stays in `create`, the shared
   edit is a few lines, and the stored answer, the limit check and the first
   prompt are in the creation's transaction. Revert: remove the `hooks`
   parameter.
4. **09:38, where idempotency lives.** Options: make stopping idempotent
   only by nature; store answers in memory; store them in Postgres. Choice:
   `orchestrator_requests`, written with the effect, plus an advisory lock
   per (session, request id) so two copies of a request take turns.
   Refusals are not stored. Reason: no state in memory; a request refused
   for a passing reason (limit) may succeed when repeated. Retention: one
   day, pruned per session on each write. Revert: lower
   `ORCHESTRATOR_REQUEST_RETENTION_MS` (not below 10 minutes).
5. **09:40, then 10:17, a `stopping` orchestrator.** At 09:40 the protocol
   refused only ended sessions and this branch refused `stopping` too, for
   every tool. The review of #37 then settled it in the protocol (its
   decision 26): a stopping session can read, and creates, messages and
   stops nothing. Choice: follow the protocol and drop the rule of this
   branch. Added here: a request that changes something share-locks the
   asking session's row in its transaction, so a stop request (which locks
   the row for update) either came first or waits. Not covered:
   `stop_worker`, whose effect is `SessionsService.stop` in its own
   transaction; a stop of the orchestrator committed in the same
   millisecond can be followed by that one stop of a worker. Revert: none
   wanted.
6. **09:41, a session not attached to the calling runner.** Options: close
   the connection as a protocol error; answer an error. Choice: `forbidden`,
   one message for "not yours" and "unknown". Reason: a wrong session id
   must not cut every session of a sandbox off the server, and the answer
   must not tell which sessions exist. Revert: one condition in `serve`.
7. **09:42, a request body that does not validate.** Context: such a frame
   fails `parseRunnerMessage`, which closes the connection. Choice: when the
   frame is recognisable as an orchestrator request (type, `requestId`,
   `sessionId`), answer `invalid_request` and keep the connection.
   Reason: a text one character too long is the agent's mistake about one
   call. Revert: remove the `refuseInvalid` call in the gateway's `catch`.
8. **09:43, the server-wide sandbox limit.** Options: `limit_reached`,
   `busy`, `internal`. Choice: `limit_reached` with its own message.
   Reason: for the agent it means the same thing, "stop a worker first".
   Revert: the `catch` of `createWorker`.
9. **09:44, a message to a worker whose runner never connected.** Options:
   `unsupported`; queue it. Choice: queue, and let delivery reject it if the
   runner lacks the capability. Reason: an orchestrator often creates a
   worker and writes to it at once; "your runner cannot record it" would be
   false then. Revert: drop the `runner_last_seen_at` condition.
10. **09:46, how a waiting worker is detected.** Options: a hook inside the
    event log's transaction; a signal-driven fold of the worker's log with a
    stored cursor. Choice: the fold, in the orchestrator module. Reason: no
    edit of the event log (which #35 also changes), no lock taken across
    two sessions' rows inside an ingest, and the EventBus keeps carrying
    signals only. Cost: a cursor table and a sweep for lost signals.
    Revert: remove `WorkerWaitingService` from `app.module.ts`.
11. **09:47, "once per change".** Choice: a wait is told for the event at
    which the activity became `needs_input`, `failed`, or `idle` after a
    `turn.completed`; a second permission request while one waits tells
    nothing. A change that cannot be told (orchestrator ended or stopping,
    runner without the capability, a notice still queued) is dropped, not
    kept for later. Reason: the protocol's wording; a late notice would be
    stale. Revert: `foldWorkerWait` and `tell`.
12. **09:48, text of the notice.** Choice: it names the worker by title and
    id, and quotes nothing the worker's agent wrote (not the permission's
    title). Reason: the server should not relay worker-controlled text as
    its own words. Revert: `workerWaitingText`.
13. **09:50, notifications.** #35 had yet to land. Choice: a narrow
    interface that finds the `needs_input` notification of a permission
    request, with a no-op implementation. Reason: #35 creates that
    notification itself, in the event's transaction, keyed by session, turn
    and request; this side only has to look it up. Revert or complete: bind
    `WORKER_WAIT_NOTIFICATIONS` to an implementation that reads #35's table.
14. **09:52, lifecycle.** Choice: `WorkerWaitingService` and
    `OrchestratorToolsService` use Nest's `onApplicationBootstrap` and
    `onModuleDestroy`, not explicit calls in `server.ts`. Reason: no edit of
    `server.ts`, which #35 changes too. Revert: call them from `server.ts`.
15. **09:55, POST body.** Choice: `POST /api/projects/:id/orchestrator`
    requires `Content-Type: application/json` (an empty object is enough),
    like the creation of any session. Revert: `@BodylessMutation()`.
16. **10:02, `docs/protocol.md`.** Choice: only move the two routes from
    "Planned routes" to the routes table. The points of the first table are
    in this description, not in the contract. Revert: move the rows back.
17. **10:04, no setting for a lower worker limit.** Choice: none for now.
    Reason: `config.ts` and the compose files are shared with parallel pull
    requests, and the sandbox limit (default 5) already applies first.
18. **10:10, creations of one connection take turns in memory.** Context:
    every creation waits for one database lock; eight creations asked at
    once each held a pooled connection (of ten) while waiting. Choice: the
    channel of a runner connection starts a creation when the previous one
    ended. Connection-scoped state only. Revert: `OrchestratorChannel.receive`.
19. **10:11, a creation that committed before a later step failed.** Choice:
    when the creation's transaction ran to its end and something after it
    throws (reading the session back), the stored answer is looked up and
    returned, not `internal`. Reason: `internal` would make the agent ask
    again under a new id and create a second worker. Revert: the `catch`
    of `createWorker`.
20. **10:18, what `read_worker_output` reads.** Context: after the review
    of #37 the fold needs consecutive events (it tells missing ones from
    their `seq`) and redacts with the server's registry. Options: read the
    last 2,000 rows whole; read every row but not the fields the protocol
    leaves out of the output whatever they hold. Choice: every row, in
    order, without `tool.call.input`, `tool.updated.input`,
    `tool.result.output` and `reasoning.delta.text`. Reason: those are the
    long fields (2,000 tool results can be 32 MB per request, 8 requests at
    once per connection). A test compares the answer with the fold over the
    whole stored events, so a fold that starts reading one of these fields
    fails it. Revert: select `payload` as it is.

19. **12:22, final protocol rebase.** The protocol advanced to `c9e3466`
    and already included usage, notifications and reviews. Options were
    to carry forward the old service body or keep the upstream
    transaction-scoped session creator. The rebase keeps `createIn`, puts
    the F1 hooks around it in the public creation transaction, and keeps
    review dispatch on its existing capability checks. To revert the
    stacking change, restore the pre-rebase F1 head `badffec`. After #37
    lands, the F1 commits can rebase from `c9e3466` onto main.
20. **12:28, first-prompt validation and failure.** Options were to infer
    support from a driver, or configure the exact runner images that
    support it. The image list matches how the server actually selects
    the runner, and defaults empty. The prompt ID is persisted with the
    worker so only the first command can trigger terminal cleanup.
    Rejection, status and the failure event commit together. To revert,
    remove the image configuration and first-prompt marker and use
    ordinary command settlement.
21. **12:28, redaction provenance.** Options were to use the latest hello,
    track provenance per event, or persist the cumulative guarantee per
    worker. A cumulative flag matches the protocol and withholds legacy
    or mixed history. A repeatable-read snapshot prevents combining an
    earlier guarantee with later events. To remove the provenance
    tracking safely, pass a false guarantee for every worker.
22. **12:30, permission notification lookup.** The notification backend
    now exists. Options were to keep the empty adapter or reuse the
    backend's permission key. The existing projection performs the
    lookup in the notice transaction, using the worker, owner, turn and
    request IDs. To revert, restore the no-op adapter.
23. **12:32, updated 13:24, migration number.** Main ends at `0011-git`,
    and #49 is still in review. F1 uses the next slot, `0012-orchestrator`.
    The down migration removes the new columns and tables.
24. **12:52, rebase after #37 merged.** Main at `a7877a2` includes the
    final protocol and #47's git credentials and branch metadata. Options
    were to adopt either side of the overlapping gateway and schema changes
    or combine them. The resolution keeps both migrations and table sets.
    It keeps branch data on attach and routes rejections through the
    first-prompt path while retaining redaction before storage. To recover
    the stacked history, use the pre-rebase F1 head `bdfaec04`.

### 2026-12-12 14:00 CET — PR #56 (live Browser panel): worker decisions

- 2026-12-12 10:14 CET. Considered local protocol definitions and stacking on PR
  #37. Used the fetched PR #37 head `87a940433ce07c91df8a93cee3534d155f642fc4`.
  This keeps validation and wire framing aligned. Rebase the feature commit past
  the recorded stacking base after the squash.
- 2026-12-12 10:16 CET. Considered page context and a second EventSource. Used
  page context to share the replay. Reuse the toolbar and sheet slots for a
  single address form and opt in to a wide panel. These changes can be removed
  with the Browser registration.
- 2026-12-12 10:17 CET. Decode asynchronously to a bitmap and paint to canvas.
  Use a short-lived image URL on platforms without bitmap decode. Considered
  buffering and dropping frames during decoding. Drop incoming frames during an
  active decode and clear the canvas and release the socket when viewing stops.
  The drawing path can be replaced inside the feature's viewer module. The
  follow-up below adjusts the initial frame-dropping choice.
- 2026-12-12 10:19 CET. Keep Navigate available for a closed browser and allow
  navigation during agent browsing, as the protocol specifies. The protocol has
  no control-ownership operation. Command policy lives in the Browser panel.
- 2026-12-12 10:22 CET. Considered injecting pixels, replaying encoded fixtures,
  and attaching a sandbox. Used mockup pixels as a synthetic PNG fixture and
  replayed the encoded frames through the screenshot harness. The capture input
  can be replaced in the Browser fixtures and shots.
- 2026-12-12 12:54 CET. Rebased onto `a7877a2b` after PR #37 merged. Considered
  retaining the new session context and reusing main’s existing context and
  query cache. Reused main’s event context and observed the page’s cached
  snapshot to preserve its component tree and stream. Reused the screenshot
  setup and readiness hooks. The Browser state and shot modules own these
  subscriptions and captures.

- 2026-12-12 13:18 CET. Review reproduced frozen addresses and missing final
  frames. Kept a single replaceable pending frame so a quiet page or replacement
  stream displays its final picture. Kept focus formatting separate from typed
  edits so an untouched address follows navigation. The changes are in the
  Browser viewer and address handlers, with regression cases for both.

### 2026-12-12 14:25 CET — PR #59 (login limits and HTTP security headers): worker decisions

- 2026-12-12 13:02 CET. For lookup and guessing resistance, considered a global
  email quota and quotas scoped to the caller. Chose address and address/email
  buckets in the existing Postgres table so a different address retains its
  login allowance. Kept the server-wide work ceiling for CPU and memory.
  Reverting the fix restores the original email key and global slot check with
  the same table.
- 2026-12-12 13:02 CET. For reverse proxy deployments, considered implicit
  forwarded-header parsing and explicit trust for a single IP field. Chose an
  explicit `X-Real-IP` mechanism to keep socket-based limiting the default and
  leave request-origin checks separate.
- 2026-12-12 13:02 CET. For browser policy, considered a framing-only CSP and a
  CSP scoped to the app's local resources. Chose same-origin resources and
  module workers plus restrictions on document bases, forms, framing and
  objects. The policy constant in `server.ts` controls these directives.
- 2026-12-12 13:09 CET. The main branch advanced by one runner-only commit
  during focused tests. Rebased the unpublished branch before its full gate to
  include that commit. The original implementation and test patches were
  unchanged.
- 2026-12-12 13:41 CET. Review identified direct sandbox connections in Compose.
  A deployment-wide trust switch would accept the header regardless of socket
  peer. Replaced that switch with an explicit proxy IP or CIDR allowlist and
  validated it at startup. An empty `ORCH_TRUSTED_PROXIES` restores socket-only
  lookup.
  [Proxy review thread](https://github.com/Neptnium/orchestrator/pull/59#discussion_r4898514729)
- 2026-12-12 14:01 CET. Review identified that full IPv6 addresses give peers in
  one prefix separate limits. Chose a `/64` in the login service so the two
  quotas and the in-flight slot use a common key. A revert to per-host
  accounting would remove the prefix reduction from that helper and retain
  IPv4-mapped normalization.
  [IPv6 review thread](https://github.com/Neptnium/orchestrator/pull/59#discussion_r4898514734)

### 2026-12-12 14:36 CET — PR #60 (Docker sandbox and runner authentication hardening): worker decisions

- **2026-12-12 12:59 CET.** Considered dropping all defaults and adding back a
  minimal set. Kept only the `NET_RAW` drop because the supported sandbox
  includes sudo, package installation and user-selected tools. Reviewed
  ownership and permission capabilities (`CHOWN`, `DAC_OVERRIDE`, `FOWNER`,
  `FSETID`), sudo and process capabilities (`AUDIT_WRITE`, `KILL`, `SETGID`,
  `SETUID`, `SETPCAP`, `SETFCAP`), and tooling capabilities (`MKNOD`,
  `NET_BIND_SERVICE`, `SYS_CHROOT`). The fake-agent E2E cannot establish that
  these are unused across user tooling. Revert by removing the create-body drop
  and recreating containers.
- **2026-12-12 12:59 CET.** Considered storing the provision-time IP or
  inspecting the live endpoint. Chose live inspect to accommodate network
  address changes and check the container's provisioned token on reconnect. A
  forwarded address cannot establish the TCP peer. Revert by removing the
  socket-peer check and provider lookup.
- **2026-12-12 13:01 CET.** Considered keeping exact runner tokens in the
  in-memory registry until sandbox teardown. Chose a format based on a new
  prefix to keep redaction working after restart without an unbounded token
  list. Revert new issuance by removing the prefix. Keep the format rule until
  prefixed tokens have been rotated out.
- **2026-12-12 13:28 CET.** Review found the format could rewrite ordinary
  identifiers. Chose base64url boundaries and an exact suffix length over a new
  token prefix so already-issued tokens keep the same format. The matcher change
  can be reverted independently of issuance.
- **2026-12-12 14:10 CET.** Rebased onto main after #58. The architecture
  conflict was resolved by keeping the Docker runner peer check and the
  orchestrator tool authorization rules. The redaction description now covers
  known values and credential formats. The wording can be reverted independently
  of the rebase.

### 2026-12-12 15:04 CET — Stale Fable sessions closed

- Context: the owner asked whether orchestrator-35, 39, 40 and 58 (idle on
  Fable for three hours) were fine. They, and orchestrator-44, were stopped
  by the Fable usage limit at about 11:45; their work went to Codex or Opus
  takeovers (62, 63, 64, 65, 68). Two of their pull requests are merged
  (#37, #47), the others are owned by the takeovers.
- Check before closing: uncommitted changes of 35, 39 and 44 had been
  saved as patches in /tmp/orch-run/handover/ at the takeover; 40 and 58
  were clean; 44's unpushed commits were replayed and pushed by 65.
- Choice: the five sessions are ended (`ao session kill`).

### 2026-12-12 15:30 CET — Workers read review threads themselves after each review

- Context: twice today a worker received only part of a review's inline
  comments (live browser #63: four findings never addressed until I sent
  them; settings modal #65: one of five), probably because their sessions
  were switched or taken over after the comments were routed.
- Choice: the shared rules now require each worker to list the unresolved
  threads on GitHub itself after every review and answer all of them;
  sent to every worker with an open PR. I also check the open thread count
  before any merge (already part of the merge steps).

### 2026-12-12 15:58 CET — Live browser (#63): third review round started by hand

- Context: the autopilot counted three rounds for #63, but the first was
  counted twice (a Claude Opus and a Codex review ran on the same head,
  bfb1fd0); the real rounds are bfb1fd0 (4 findings) and f631c2f (3).
- Choice: one more round by Codex on 78a79a0, the third and last; after it
  I decide. The pull request is held in the autopilot meanwhile.

### 2026-12-12 16:05 CET — Live browser (#63): decision after three review rounds

- Context: Codex reviewed the runner, server and image side of the live
  browser three times (4, 3, 3 findings); all real, about recovery after a
  runner restart, redaction of navigation fields, screencast cleanup and
  navigation deadlines. The last three concern deadlines only (cold
  start, Back/Forward, Reload) and the first explains the red CI on the
  hosted runner's real Chromium.
- Choice: fixed test-first with CI green, the orchestrator reads the diff,
  trial with the e2e and the browser steps, merge without a fourth round.
- TO REVIEW FIRST (already noted): Chromium runs with --no-sandbox inside
  the sandbox; see ARCHITECTURE.md in the PR.
- How to revert: `git revert` of the squash commit.

### 2026-12-12 16:06 CET — Known limitations F19 and F12 started; F15 left for the report

- Context: all protocol pull requests of the plan are merged, so the last
  known limitations no longer wait on a serialized protocol track; a
  builder slot freed at 16:05 (#68 merged). Final verification starts by
  20:30.
- Choice: F19 (status as a projection of the log) and F12 (receipts and
  delivery) on Codex, one pull request each, protocol + server + runner as
  needed, test first. F15 (recovery when a runner's state file or volume is
  lost) is not started: it needs a recovery protocol that cannot be
  designed, reviewed and merged before 20:30; it stays in "Known
  limitations" and the report.
- Risk: F12 touches delivery paths that many merged features use; its
  trial runs the e2e and the browser steps, and it is not merged if it is
  not approved by 20:00.

### 2026-12-12 16:11 CET — #71 review round 2: changes requested

#71 round 2 changes requested (environment fetch retries without backoff).
Forwarded with the thread file; also asked for the small optional startCue fix
(reject/resend on storage failure) and a documented note on background processes
holding the step pipe open. Why: both are cheap and avoid a stuck command or a
confusing timeout.

### 2026-12-12 16:14 CET — Merge order: #64 before #62

Merge order: #64 (S1, approved round 3, green) goes before #62 even though #62
is also approved. Why: #64 is ready now while #62's rebased head is still
gating; merging it creates mechanical conflicts for #62 (README, compose), #63
(README, runner-gateway.ts) and #69 (.env.example, compose), which their workers
rebase after the merge.

### 2026-12-12 16:19 CET — #62 rebased head range-diffed and still treated as approved

#62 rebased head 946a315 checked against approved 51bf7a8 with git range-diff:
commits 1,2,4,5 identical; 3,6,7 differ only in rebase context and a reflowed
doc comment; new commit 946a315 adds 2 test lines (pull-request snapshot during
bounded replay). Treated as still approved, no new review round. It needs one
more rebase after #64 (README, compose); I will range-diff again before its
trial.

### 2026-12-12 16:28 CET — #69 after review round 3: one required fix, two optional

#69 after review round 3 (1 P2: BlobLimitError surfaces as retryable internal
500): required fix plus optional 1 (run stuck in 'starting' blocks later firings
until restart, a liveness bug) and optional 3 (docs wording). Receipt pruning
(about 35k rows per automation per year) left as a known limit. No further
review round; I read the fix diff before the trial.

### 2026-12-12 16:28 CET — Migration merge order enforced (Kysely refuses unordered migrations)

Migration merge order is enforced: Kysely's Migrator on main runs with default
options (no allowUnorderedMigrations), so a lower-numbered migration merged
after a higher one would fail startup on databases that ran the higher one.
Order: 0014 #62, 0015 #70, 0016 #69. If a later-numbered PR is ready first, it
is renumbered at merge time instead of merging out of order.

### 2026-12-12 16:28 CET — #63 rebase over #64: browser frames under the inbound frame budget

#63 rebase over #64: asked the worker to check that browser frames (binary
screencast) go through #64's new inbound frame budget, which #64 listed as not
verified.

### 2026-12-12 16:29 CET — #65 after review round 3: both findings fixed, no further round

#65 after review round 3 (2 P2: Cues opens a second SSE over the orchestrator
chat; a failed background refresh drops Environment/Cues drafts): both fixed by
the worker, no further review round; I read the diff before a --ui trial. #65
merges after #70 so main never ships settings UI calling routes that do not
exist yet.

### 2026-12-12 16:51 CET — #62 rebased over #64 and accepted without another round

#62 rebased over #64 at 6cc38bf: range-diff vs 946a315 shows README/compose
context only, plus c928f18 (test) and 6cc38bf (one line: publish sandbox.ended
when a history-exhausted sandbox is scheduled for cleanup, so #64's runner-link
closing also applies). Read and accepted without another review round; trial
--e2e started.

### 2026-12-12 16:51 CET — #71 approved in round 3; optional startCue fix read by the orchestrator

#71 approved in round 3 (b948000); held so the optional startCue fix (2c39b4e)
does not trigger a 4th round: I read it myself. Merge order: #71 may merge
before #70, because project-environment.ts treats the server's default Nest
'Cannot POST <path>' 404 as an empty environment, so a server without #70's
route keeps sessions running.

### 2026-12-12 16:55 CET — Finished review sessions X8 and X9 left as they are

X8 (orchestrator-57, UI review) and X9 (orchestrator-68, security review) are
finished one-shot review sessions, idle since about 11:48 and 12:50 CET; their
reports were split into X10-X12 and S1-S4, all merged or merging. Left as they
are (no kill: a finished report is not a reason to end a session).

### 2026-12-12 16:55 CET — Deferred security findings: SEC-07 started as S5, SEC-08 and SEC-09 not started

Deferred security findings with time left before the 20:15 code cut-off: SEC-07
(one user's sandbox rewrites every user's model catalog) spawned as S5 on Codex
(orchestrator-80): small, server-only, isolated. SEC-08 (attachment retention
and quotas) and SEC-09 (notification, receipt, usage and timestamp caps) are NOT
started: SEC-08 overlaps the blob-store code of the open #69 and needs a
retention job; SEC-09 overlaps X7's notification wiring (#74) and event ingest.
Both go to the report as known security gaps with the review's smallest fixes.

### 2026-12-12 16:56 CET — #63 (K1 live browser) accepted after review round 3

#63 (K1 live browser) after round 3, decided by me: read the round-3 fix 254ff7e
(shared deadline for Back/Forward, reload confirmed only by the loader its own
reload started, Page.stopLoading on timeout, cold start 14 s within the 15 s
RPC) and the #64 rebase of the relay (binary browser frames relayed at once to
viewers with buffer space, never retained; each frame capped by the gateway's
maxPayload MAX_FRAME_BYTES). 0 open threads. Accepted; trial with --ui after #62
merges.

### 2026-12-12 17:00 CET — #72 gate failure in reviews.test.ts:215 not attributed to the PR

#72 (F12) gate failed once on apps/runner/test/reviews.test.ts:215 ("gives the
agent the pull request diff, also when main moved on and the pull request is
long", HEAD left at main's sha instead of the PR head, 12.7 s under load 15-20).
8/8 passes on the branch and 8/8 on clean main d19cc512: not attributable to the
PR. Worker allowed one gate rerun.

### 2026-12-12 17:05 CET — Gate: integration slot pool raised from 2 to 3

gate.sh: integration slot pool raised from 2 to 3 (atomic replace). Why: load
about 8 on 14 cores / 48 GB, while several gates waited 20+ min for an
integration slot (#65 since 16:44) with the code cut-off at 20:15. Short pool
stays at 2; revert if load passes about 20 or a timing test fails.

### 2026-12-12 17:08 CET — Finished sessions archived at the owner's request

Owner asked (17:05) to put finished sessions in the archived state: ao session
kill (restorable with ao session restore) on every idle worker whose PRs are all
merged, plus the finished review sessions X8 (orchestrator-57) and X9
(orchestrator-68) and orchestrator-71 (#62 merged). A first attempt at 17:02 was
stopped by the owner before it ran; this one follows their explicit request.

### 2026-12-12 17:08 CET — #71 optional fix accepted; archive run

#71 optional fix 2c39b4e (reject a command cue whose start cannot be recorded, 3
lines in session-runtime.ts plus a test) read from the worker's worktree and
accepted without a 4th review round; trial --e2e as soon as it is pushed with
its gate passed. Archive run: 41 sessions archived, the others on the list were
already terminated; 9 active workers remain.

### 2026-12-12 17:09 CET — Gate: integration pool back to 2 slots

gate.sh: integration pool back to 2 slots (atomic replace). Why: 5-minute load
30 (1-minute 22) after #62's merge started five rebased gates at once, above the
20 threshold set at 17:06. Gates that already hold int-3 finish normally.

### 2026-12-12 17:17 CET — Two Opus workers spawned: R1 (review checkout race) and S6 (SEC-08)

Owner (17:10): about 10% of the weekly Claude quota left, reset in about 1h45,
allowed Opus workers in fast mode for a boost. Spawned two focused Opus 5.5
xhigh workers (under the 97% rule): R1 (orchestrator-81) investigates the
intermittent review-checkout failure (reviews.test.ts:215, HEAD on main instead
of the PR head) and fixes it if it is a product race; S6 (orchestrator-82) the
smallest SEC-08 fix (per-user attachment quota, pending row before blob with
orphan sweep, retention of unreferenced attachments; not the blob-store budget,
which #69 is changing). Only two, because Opus reviews of the Codex PRs draw on
the same quota. Fast mode could not be enabled: ao spawn and ao session switch
have no speed option, and '/fast' sent with ao send arrives as plain text; the
workers run at normal speed (labels corrected).

### 2026-12-12 17:17 CET — Not started with the extra capacity: SEC-09, F15, Q2

Not started with the extra capacity: SEC-09 (waits for #74, same notification
code), F15 (protocol change, too large for the time left), Q2 agent accounts
page (depends on #70 and is too large).

### 2026-12-12 17:18 CET — #74 round 1: the brief's archived-session rule was wrong and is withdrawn

#74 round 1: the reviewer found that raise() drops notifications for archived
sessions, which my X7 brief had asked for; docs/protocol.md says archiving does
not stop a session and needs_input already reached archived sessions. My brief
was wrong: instruction withdrawn, worker told to keep notifying archived (not
deleted) sessions and fix the tests.

### 2026-12-12 17:18 CET — #65 round-3 fix accepted; merge order relative to #70 relaxed

#65 round-3 fix 88295cb read and accepted (editors and drafts stay mounted on a
refetch error with the error shown above; Cues follows liveProjectId so it
reuses the open stream). Merge order relaxed: the settings tabs show 'This
server does not support ... yet' on a missing route (isLoadingError +
isMissingRoute), so #65 may merge before #70 if #70 is not ready when #65's turn
comes; #70 first otherwise.

### 2026-12-12 17:21 CET — #63 rebased over #62 with unchanged code

#63 rebased over #62 at 591bfb8: range-diff vs 254ff7e shows only README context
in the relay commit; code identical to the head I read. Trial --ui right after
#71's trial merges.

### 2026-12-12 17:22 CET — Merge order of #71, #65 and #63 after a conflict

premerge: #63 conflicts with #71 (runner.ts, session-runtime.ts). Order: #71
(trial running), then #65 trialled alone with --ui while #63 rebases onto #71,
then #63 --ui.

### 2026-12-12 17:26 CET — Migration numbers fixed by merge order: #75, #70, #69

Migration numbers fixed by merge order: #75 (SEC-07, approved round 1) 0015, #70
0016, #69 0017. Why: #75 is small and approved and will be ready before #70;
assigning now avoids a second rename. #75 held in the autopilot; its rebased
head will be range-diffed against the approved f111775.

### 2026-12-12 17:27 CET — #63 hosted CI red on the real-Chromium cold start

#63 hosted CI red on 591bfb8: real-Chromium cold-start test (22 s, status error)
and its dependent; same code passed hosted CI on 254ff7e. Sent to the worker as
the PR's to fix (deterministic on slow hosts), combined with the rebase over
#71.

### 2026-12-12 17:30 CET — #71 merged; #65 trialled ahead of #70

#71 merged (99903b7). #65 trial --ui started now, ahead of #70 (still rebasing
its round-2 fixes, round 3 pending): applying the 17:19 rule that #65 may go
first because its tabs handle the missing routes. #63 and #72 asked to rebase
over #71.

### 2026-12-12 17:41 CET — Gate: third integration slot re-added; #70 migration rename

gate.sh: third integration slot re-added (atomic replace); load 12, four gates
queued for integration (#70 18+ min). Same revert rule (load above about 20).
#70 told to rename 0015->0016, push with lease at once so CI starts, and re-gate
the renamed head.

### 2026-12-12 17:47 CET — Final migration numbers by predicted merge order

Final migration numbers (predicted merge order): #75 0015, #73 0016 (F19: round
1 found only the temporary 0090 name), #70 0017 (round 3 still pending after two
rounds with findings), #69 0018 (after #70), #76 later. Why: Kysely rejects
unordered migrations; #73 is likely ready before #70. #71's worker confirmed
cleanup and was archived; #65 merged at 17:45 (d685373).

### 2026-12-12 17:48 CET — Gate: integration pool raised from 3 to 4 slots

gate.sh: integration pool 3 -> 4 slots (atomic replace). Load 5.7 with three
integration runs in progress and about ten gates alive, several queued 20+ min;
integration runs are I/O-bound. Revert rule unchanged (load above about 20).

### 2026-12-12 17:52 CET — #76 (SEC-08): retention of used attachments made opt-in

#76 (S6, SEC-08) ready: asked to make the retention of attachments that prompts
used opt-in (default 0 = keep while the session/user exists) instead of 168 h by
default, since deleting files shown in old session history was not in the brief;
final migration 0019.

### 2026-12-12 17:54 CET — #74 gate failure from the git-maintenance race; retry allowed

#74 gate failed in apps/runner/test/reviews.test.ts (ENOTEMPTY removing a seed
repo's .git/objects), 8/8 branch and 8/8 main in isolation: same root cause R1
found (git detached auto-maintenance racing fetches and removal; fix in #77).
Retry authorized; push now so CI starts.

### 2026-12-12 17:54 CET — Merge priority: #77 right after #75

Merge priority: #77 (R1, runner-only, maintenance.auto=false) goes right after
#75 once approved, because the git-maintenance race it fixes hits other PRs'
gates (#72 16:50, #74 17:55). No migration, so it does not affect the migration
order.

### 2026-12-12 17:57 CET — #63 rebased over #71 and accepted

#63 rebased over #71 at 583155f: read the merged session-runtime detach (browser
sessionClosing, cue abort and wait, project Cleanup script, environment cleared,
session.detached last) and the agent env (project environment + git tool env);
new commit 583155f is test-only (DevTools startup allowance in the Chromium
fixture). Accepted; trial --ui started while hosted CI reruns.

### 2026-12-12 18:00 CET — #70 review round 3 started by hand

#70 round 3 started manually on a9322592 (Codex): the dashboard's thread count
was stale (2) while GitHub shows 0 open, which blocks the autopilot. The coming
migration rename to 0017 will be read by me, not reviewed again.

### 2026-12-12 18:02 CET — Faster merging: stacked speculative trials, batch trials and X13

Owner asked to speed up merging (18:02). Changes: (1) stacked speculative trials
in parallel: while trial A runs in /tmp/orch-run/trial-wt, run trial-batch A+B
in the orchestrator worktree; after A merges, B merges if the tested tree equals
main+B; (2) batch trials for PRs approved together that do not conflict. Trials
are never skipped and red CI never merges. (3) X13 spawned on Codex:
apps/server/test/pull-requests.int.test.ts:1428 (rate-limit backoff, from #49)
fails about 5/8 on clean main d6853736 (reported by orchestrator-78), which
would block the final verification of main.

### 2026-12-12 18:03 CET — #70 after review round 3: stop-job fix required

#70 after review round 3 (1 P2: stop job keeps waiting for detach after the
session fails on its history budget during cleanup; with ORCH_MAX_SANDBOXES=1
teardown waits up to 15 min): fix required with a test, in the same push as the
0017 rename; no further review round; held in the autopilot; I read the diff
before the trial.

### 2026-12-12 18:06 CET — #77 approved in round 1; stacked trial with #63

#77 (R1) approved round 1 (Codex) at 9b0cee3, gate+e2e PASS, CI green. Stacked
trial started in parallel: trial-batch --e2e 63:583155f 77:9b0cee3 (orchestrator
worktree) while #63's own --ui trial runs in trial-wt. If #63 merges, #77 merges
on the batch result after the tree check.

### 2026-12-12 18:07 CET — orchestrator-54 (M2) archived

orchestrator-54 (M2, #65 merged 17:45) archived after it confirmed cleanup, at
the owner's request.

### 2026-12-12 18:11 CET — Correction: a second trial worktree for parallel stacked trials

Correction: trial-batch.sh used the same worktree and lock as trial-merge.sh, so
the 18:08 'parallel' batch was only queued; stopped it. Added a second trial
worktree /tmp/orch-run/trial-wt2 (own lock /tmp/orch-run/trial-wt2.lock and own
gate slot slot-trial2.lock; scripts replaced atomically). Stacked trial started
there: --e2e 63:583155f 77:9b0cee3 75:bda235d (#75 rebased head range-diffed
against approved f111775: rebase context plus a rename-only commit, accepted).

### 2026-12-12 18:14 CET — #70 gate failure from the review-checkout race; retry on the final head

#70 gate failed on the runner review-checkout race again (0/8 branch, 0/8 main
in isolation): retry authorized, on the final head only (0017 rename + rebase
over #63).

### 2026-12-12 18:16 CET — #76 round-1 fixes accepted; the quota counts only unused uploads

#76 round-1 fixes at 8fdbb45 (opt-in TTL for used attachments, 0019, compose
passthrough, temp files removed via a per-attachment prefix, 409 for a pending
attachment). Accepted the worker's decision that the per-user quota counts only
unused uploads (otherwise kept used files would make it a lifetime cap with no
delete route). Asked to confirm old-layout attachments (key without /data) still
work after upgrade.

### 2026-12-12 18:17 CET — Code freeze moved from 20:15 to 20:45

Code freeze moved from 20:15 to 20:45 (owner asked why 20:15): the REPORT will
be drafted from the logs from about 19:30 in parallel with the last merges,
which takes about 30 min off the tail (final gate on main, e2e x3, e2e:ui,
renders, REPORT PR, cleanup, secret scan; run ends 22:20). Gives #72 and #76
more time. Final verification of main starts as soon as the last code PR merges,
at the latest 20:50.

### 2026-12-12 18:17 CET — orchestrator-65 (K1) archived

orchestrator-65 (K1, #63 merged 18:13) archived after it confirmed cleanup.

### 2026-12-12 18:18 CET — Attachment delivery to the runner is missing on main; A1 spawned

Found while checking #76: the protocol's attachment delivery (runner download
route GET /api/runner/sessions/:id/attachments/:attachmentId, prompt.attachments
capability) is not implemented on main, so the server refuses every prompt with
attachments (users can upload, the agent never gets them). Spawned A1 on Codex
(orchestrator-84 expected) with a strict time box: PR by 19:30, else report;
builds on #76's storage layout.

### 2026-12-12 18:19 CET — Review round 2 of #76 and #74: four fixes required

Round 2: #76 (2 P2: retained attachment bytes unbounded per user -> separate
per-user retained-bytes cap; reference marks must commit with the prompt command
in one transaction) and #74 (2 P2: worker_waiting still excludes archived
sessions -> drop, consistent with the withdrawn brief line; ci_failed raised
while checks pending loses the fixing text -> gate on !pending, two-check test).
All four fixes required.
