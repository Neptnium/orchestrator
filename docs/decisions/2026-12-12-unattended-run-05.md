# Decisions: Unattended run, part 5

[Decision log index](../../DECISIONS.md)

### 2026-12-12 18:19 CET — Code freeze moved from 20:45 to 21:15

Owner offered to delay the code freeze (18:25). Code freeze moved to 21:15 (from
20:45): the freeze only protects the final verification + REPORT + cleanup tail
(about 1h15-1h45); with the owner's offer the run may end about 22:45-23:00
instead of 22:20. Final verification starts as soon as the queue is empty, at
the latest 21:20; REPORT drafted in parallel. Gives A1 (attachment delivery),
#72 and #76 room to finish.

### 2026-12-12 18:20 CET — #73 approved in round 2; rebases after #75

#73 approved round 2 (72b1c77); conflicts with #75 on database.ts, so it rebases
after #75 merges; held in the autopilot; range-diff then trial.

### 2026-12-12 18:21 CET — #78 (X13) approved in round 1; stacked trial with #77 and #75

#78 (X13) approved round 1 (Opus) at de36dd1, test-only; held; stacked trial in
trial-wt: --e2e 77:9b0cee3 75:bda235d 78:de36dd1 on main 91a31d9, in parallel
with the trial-wt2 stack (63+77+75).

### 2026-12-12 18:23 CET — #76 round-2 fixes: one per-user total byte cap for attachments

#76 round-2 fixes (head 051ee9c): accepted the worker's cap design
ORCH_ATTACHMENT_MAX_USER_TOTAL_BYTES (all of a user's attachment bytes, used +
drafts, default 2 GiB, checked at upload under the user lock; draft quota 200
files / 1 GiB unchanged; used files never deleted to make room) instead of my
'retained 1 GiB' suggestion: at upload a retained-only cap equals a total cap,
and 1 GiB would make the draft byte quota redundant. Round 3 (last) follows
automatically.

### 2026-12-12 18:26 CET — orchestrator-81 (R1) archived

orchestrator-81 (R1, #77 merged 18:26) archived after it confirmed cleanup.

### 2026-12-12 18:34 CET — Hard code freeze dropped; no new feature work

Owner (18:31): fine for the run to end later if that lets it finish. Hard code
freeze dropped: code PRs keep merging while they converge; final verification
(gate on main, e2e x3, e2e:ui, renders, REPORT, cleanup, secret scan) starts
once every open code PR is merged or deliberately left out (review rounds
exhausted with a non-trivial remaining issue, or repeated red trials), each
left-out PR recorded with its reason. The REPORT draft still starts in parallel.
No new feature work is started from now on, except fixes needed to make main
pass.

### 2026-12-12 18:34 CET — #76 after review round 3: per-user attachment count cap required

#76 after review round 3 (1 P2: empty used attachments escape both byte caps,
unbounded count on the blob volume): decided fix = total per-user count cap
(default about 10000) with the rebase over #75 in one push; no further round;
held; I read the diff before the trial.

### 2026-12-12 18:35 CET — S7 (SEC-09) spawned on Opus

Owner (18:36): Claude quota resets at 19:00, use Claude more. Spawned S7
(SEC-09, the last open security finding) on Opus: timestamp clamp and usage cap
first from main, notification caps after #74 merges. After 19:00: REPORT draft,
log batch 6 docs PR and renders refresh on Opus. Not started: F15 and Q2
(multi-hour, protocol change / real credentials; listed as next steps in the
report). Fast mode remains unavailable through ao.

### 2026-12-12 18:37 CET — #74 approved in round 3; trial started

#74 approved round 3 (Opus) at ef17fc7; held; no conflict with main; trial --e2e
started in trial-wt. #73 will stack on it in trial-wt2 once rebased. S7 told:
notification parts after #74 merges.

### 2026-12-12 18:38 CET — #72 gate failure in browser.int.test.ts:544; retry allowed

#72 gate failed on apps/server/test/browser.int.test.ts:544 (screencast timeout,
from #63 merged 18:13); 8/8 branch and 8/8 main in isolation: retry authorized.
WATCH for the final verification of main: if it fails in a gate on main, assign
a deflake. #70 told again: migration 0017, not 0016.

### 2026-12-12 18:43 CET — #73 rebased over #75; stacked trial with #74

#73 rebased over #75 at 882a381: range-diff vs approved 72b1c77 shows only the
new 0015 context in database.ts; accepted. Stacked trial in trial-wt2: --ui
74:ef17fc7 73:882a381 (F19 touches web), in parallel with #74's own --e2e trial
in trial-wt.

### 2026-12-12 18:48 CET — #80 (S7, SEC-09) open as a draft with migration 0020

#80 (S7, SEC-09 parts 1-2) open as draft: final migration 0020; asked to verify
the runner's behaviour when a batch with future ts is refused (no resend loop,
clear terminal state, or clamp if the protocol allows).

### 2026-12-12 18:50 CET — #76 round-3 fix accepted; trial stack with #70 and #69

#76 round-3 fix 9e21e43 read and accepted (total per-user count cap
ORCH_ATTACHMENT_MAX_USER_TOTAL_COUNT=10000 in the same query and lock as the
byte caps; red test first). Migration 0019 must follow #70 (0017) and #69
(0018): no renumbering; #70 + #69 + #76 will be trialled as one stack (--e2e)
once #70 and #69 are ready.

### 2026-12-12 18:50 CET — #70 pushed again with migration 0016; explicit rename request

#70 pushed 9f99559 still with 0016-settings despite three corrections (messages
crossed); sent an explicit rename instruction asking for an acknowledgement.

### 2026-12-12 18:54 CET — #79 (A1, attachment delivery) review round 1: required fix

#79 (A1) round 1: required fix = embed attachments only under
per-file/per-prompt budgets (images <= 5 MB), resource_link above; docs note
taken; re-download per prompt and partial dir after a crash listed as known
limits.

### 2026-12-12 18:55 CET — #69 changes since review round 3 accepted

#69 changes since round-3 head 559f2ac read and accepted: 246968c
(BlobLimitError -> final limit_reached), ed60c32 (a 'starting' run whose launch
job is gone is failed with session_not_created, unblocking later firings and
manual runs; run lock prevents racing an in-flight launch), 1482ada (rebase
leftover field removed), b3e3dc0 (0018 rename), 651a3f6 (owner-scoped model
validation test). Ready for the #70 + #69 + #76 stack once #70 has 0017.

### 2026-12-12 19:00 CET — #70 interrupted to resend the migration rename

#70 head b9be146 still registers 0016-settings; the worker received the explicit
rename request at 18:50 but kept on its own plan. Interrupted its turn (ao
session interrupt) to resend the rename as a fresh instruction once it reads
idle.

### 2026-12-12 19:03 CET — #72 (F12) approved in round 2; rebase over #73 requested

#72 (F12) approved round 2 (Opus) at ac17f9e; held; rebase over #73 requested;
range-diff then trial.

### 2026-12-12 14:48 CET — PR #61 (project settings, automations and artifacts protocol): worker decisions

1. **2026-12-12 09:30 CET — Where environment values travel.** Context: the
   brief offered "at container creation or in the attach command". Options:
   container environment at creation; a field of `session.attach`; an HTTP
   runner route like git credentials. Choice: the HTTP route
   (`runnerEnvironmentPath`), fetched at each session start. Reason:
   `session.attach` is stored in `runner_commands` and resent, frames are
   buffered and can be logged, container environment is visible through
   `docker inspect` and fixed for the sandbox's life. Revert: add an optional
   `environment` to `session.attach` and drop the route.
2. **2026-12-12 09:30 CET — Every environment value is write-only.** Context:
   the Environment mockup shows one value in clear and a "Secret" badge on
   another; the brief forbids any value in a browser-bound schema. Options: a
   `secret` flag with readable plain values; all write-only. Choice: all
   write-only and all registered for redaction; the list item is a strict
   object. Revert: add `secret: boolean` and an optional `value` for plain
   variables.
3. **2026-12-12 09:35 CET — Scripts reach the runner in `session.attach`.**
   Options: in the attach command, or fetched. Choice: attach (`scripts`,
   enabled steps with resolved titles). Reason: not secret, small (20 steps ×
   4,000 chars at most), and a snapshot keeps a session's setup and cleanup
   fixed. Revert: an HTTP route like the environment's.
4. **2026-12-12 09:35 CET — A failed Setup step stops the launch.** Context: the
   mockup says "A failed step stops launch." Choice: fatal `agent.error`
   `setup_failed`, the agent never starts, no `session.ready` (status
   `provisioning`, activity `failed`), prompts end with `driver_unavailable`,
   exactly as a driver that could not start. Cleanup is best effort (every step
   runs). An interrupted step runs again. Revert: let the agent start after a
   failed setup with a non-fatal error.
5. **2026-12-12 09:40 CET — One event pair for every script run.** Options:
   separate events for setup/cleanup and command cues; one pair with an
   `origin`. Choice: `script.started` / `script.finished`, `origin` `setup` /
   `cleanup` / `cue`, output handled like `tool.result`. Reason: one timeline
   block, one runner path. Revert: give the `cue` origin events of its own.
6. **2026-12-12 09:40 CET — Command cues get a runner command.** Context: no
   existing path runs a user's shell command. Choice: `session.run_script` /
   `session.stop_script` behind `scripts`, one command cue at a time per
   session; the server reads the command from the cue row, so the browser cannot
   send arbitrary shell text. Prompt cues reuse `session.prompt` unchanged,
   without a source ("sent as your message"). Revert: drop the two commands and
   the `cue` origin.
7. **2026-12-12 09:45 CET — Inheritance without changing the create schemas.**
   Context: `CreateSessionRequestSchema` and `EnsureOrchestratorRequestSchema`
   fill defaults, so "absent" is lost after parsing. Options: make their fields
   optional (changes server and web types); read the raw body. Choice:
   `chosenAgentFields(body, parsed)` (generalises the existing
   `choseApprovalMode`) and `resolveSessionAgent`; a model inherits only with
   its driver, an effort only with its model. P4's `create_worker`: a null
   driver, model or effort now resolves against the project's worker agent.
   Revert: make the request fields optional.
8. **2026-12-12 09:45 CET — The catalog check trusts only reported model
   lists.** Choice: `unknown_model` only when `modelsSource` is `reported`,
   static lists may be incomplete; no model name in the protocol. Revert: check
   static lists too.
9. **2026-12-12 09:50 CET — Cron subset matched to pg-boss's cron-parser
   5.10.7.** Choice: five numeric fields with `*`, `*/n`, `n`, `a-b`, `a-b/n`,
   lists without a repeated value (cron-parser refuses `1-5,3` and `0,7`), no
   names, macros or seconds, never-running expressions refused, runs at least 15
   minutes apart. Checked with a scratch script over 20,000 random expressions:
   every accepted one is accepted by cron-parser with identical fields. Next-run
   times come from the scheduler (`previewSchedule`), not from a
   re-implementation, so daylight-saving behaviour stays pg-boss's. Revert:
   widen the subset after checking it against cron-parser again.
10. **2026-12-12 09:50 CET — Automation runs never overlap and keep their
    session.** Choice: a run is skipped while the previous one is `starting` or
    `running`; the session stays after the run; the outcome is folded from the
    prompt's turn. Revert: allow overlap, or stop the session when a run ends.
11. **2026-12-12 09:50 CET — Artifacts: upload first, then an event.** Choice:
    the runner uploads the bytes over HTTP (`requestId` idempotent, SHA-256
    checked), then writes `artifact.created`; the server refuses the event when
    the id is not the session's or size or digest differ. Downloads are always
    `attachment`, with `nosniff` and `CSP: sandbox`. Revert: register through an
    event carrying a blob reference.
12. **2026-12-12 09:55 CET — Not modelled from the mockups.** "Project folder"
    (a sandbox has no folder of the user's machine), "Workers request a built-in
    review" (no worker review tool; auto review covers it), project deletion,
    and a notification for a failed automation run (a new notification type
    breaks older clients' parsing). Follow-ups below. Revert: add them in a
    later protocol PR.
13. **2026-12-12 10:35 CET — Minimal server edit on the newer base.** Context:
    on `main`, `toProject` returned the raw settings column, which no longer
    type-checks against `Project`. Options: leave the build red; change the
    mapper. Choice: `toProject` parses settings with their defaults and sends
    `defaultBranchAuto: false` until M1 adds a column; the column is typed as
    the stored shape (`ProjectSettingsInput`). The live mapper supplies read
    defaults while M1 implements writes. Decision 16 describes how PATCH handles
    these fields. Revert: drop the two mapper lines once M1 replaces them.
14. **2026-12-12 10:00 CET — An automation run stays valid without its
    session.** Found in self-review: the run consistency check required a
    session for `running`, `succeeded` and `turn_failed` runs, but `sessionId`
    becomes null when the session is deleted. Fixed with a failing test first.
    Revert: none intended.

15. **2026-12-12 12:50 CET — Rebase onto `main` after #37.** Conflicts only
    where both sides add entries: the capability list (`redaction.stream` from
    #37, then this PR's four), the capability rules paragraph, the "Planned
    routes" table (main's list plus this PR's rows), and the server schema's
    imports. Nothing of #37's "Worker start" rules or redaction changes is
    altered. Revert: none intended.

16. **2026-12-12 13:29 CET — Reject unsupported project patches.** The protocol
    accepts `settings` and `defaultBranchAuto` before the server can persist
    them. Keeping the DTO and rejecting either field at the controller prevents
    successful responses for partial or empty writes. Remove the guard when M1
    persists both fields.
17. **2026-12-12 13:29 CET — Validate runner references before appending a
    batch.** The gateway can parse artifact and script events as soon as the
    protocol lands. Reject the entire batch early to keep unverified references
    out of the log. O1 replaces the artifact guard with ownership and metadata
    validation. The script blob key guard stays in place when M1 adds
    server-side offloading.
18. **2026-12-12 13:29 CET — Scan unquoted values for comments before
    trimming.** Retaining the raw value for comment detection preserves the
    distinction between an empty assignment followed by a comment and a literal
    leading hash. Reverting the scan order would reintroduce the import bug.
19. **2026-12-12 13:29 CET — Use the raw weekday field for wildcard detection.**
    Expanded values lose the distinction between `*` and an explicit range
    spanning all weekdays. Match cron-parser by treating only `*` as
    unrestricted in the accepted subset. Reverting to array length would reject
    schedules pg-boss can run.

20. **2026-12-12 13:51 CET — Parse nested project defaults for each project.**
    Zod's shallow object defaults reused role objects and script lists. Parse
    empty nested inputs with `prefault` so each output gets fresh values while
    the stored shape remains compatible. If `prefault` is replaced, use a parse
    callback that also allocates fresh nested values.
21. **2026-12-12 13:51 CET — Preserve the original script and cue source.**
    Trimming changed shell syntax such as an escaped trailing space. Check for
    blank text without transforming it. A body-only cue PATCH has no kind at
    parse time, so cue parsing preserves whitespace for every kind. Revert only
    with a parser that preserves command source across both request and runner
    messages.
22. **2026-12-12 13:51 CET — Enforce the minimum interval at run admission.**
    Wall-clock cron validation cannot enforce elapsed time across a clock change
    or queue delay. Keep the cron precheck and require O1 to reserve each
    scheduled or manual start atomically with the overlap and elapsed checks.
    Record skipped admissions distinctly for O2. To replace the guard, an
    alternative must preserve the elapsed minimum across time-zone transitions
    and queue delay.

23. **2026-12-12 14:10 CET — Rebase the approved series onto current main.**
    Main moved the two orchestrator endpoints from planned routes into the live
    API section. Keep those live entries, keep both Browser rows, and add every
    P5 planned route once. The range-diff against the approved `dcc70f3c` head
    shows this table resolution as the only patch difference. Rebase against a
    different base only if the merge target moves again.

### 2026-12-12 14:48 CET — PR #55 (orchestrator home and chat): worker decisions

All on 2026-12-12 (Europe/Paris).

1. **10:24 — How the timeline draws the orchestrator's blocks.** Context: the
   session timeline had no extension point. Options: teach
   `fold.ts`/`TimelineRow` the orchestrator's events; a side-effect registry; a
   `chatBlocks` shell contribution typed with protocol types only. Choice:
   `chatBlocks`. Reason: the orchestrator code stays in its folder, the session
   feature asks blocks without knowing them, and it works like the other
   contribution lists. Revert: drop the key and its four call sites
   (`TimelineRow`, `ToolCallLine`, `SessionPage`, `buildRegistry`); orchestrator
   prompts then show as the user's bubbles again.
2. **10:26 — The chat is the session page inside `/projects/:id/orchestrator`.**
   Options: redirect to `/sessions/:id`; render the session page at the
   orchestrator's address. Choice: render it there. Reason: the entry points
   keep one address, the project's row stays selected and the page holds the
   project stream. Revert: replace `<SessionPage>` in `OrchestratorPage` with a
   `navigate({ to: '/sessions/$sessionId', replace: true })`.
3. **10:28 — Two SSE connections on the orchestrator's chat (superseded by
   decision 23).** Context: `apps/web/README.md` keeps one stream per tab; the
   protocol and the brief want the spawned rows live from the project stream.
   Options: poll the project's sessions every 5 s; follow the project stream.
   Choice: the stream, only on the orchestrator's chat (its session stream plus
   the project's, shared with the sidebar). Revert:
   `useScopeSessions(projectId, false, …)` in `SpawnedAgents` (polled, 5 s
   late).
4. **10:30 — When the home shows.** Context: the brief says "when the session
   has no turn yet"; the home DTO only says whether a session exists, and
   reading its events would open another stream. Choice: the home while
   `session` is null; a first prompt that fails after the session was created
   keeps the home (sending again reaches that session); after a reload such a
   session shows its empty chat with its composer. Revert: n/a (a field in the
   DTO would make it exact).
5. **10:31 — The home's default agent.** Options: `fake` (the protocol's and the
   New task dialog's default); the first driver the server can run. Choice: the
   first available driver other than `fake`, `fake` only when alone; model,
   effort null; approval `approve_for_me`. Reason: an orchestrator on the
   scripted driver does nothing, and the project settings that would choose it
   are out of scope. Revert: `defaultSelection` returns `{ driver: 'fake', … }`.
6. **10:33 — The top-bar link.** SPEC says an icon button on session pages,
   V2WorkerInfo.html shows the "Orchestrator" text button: followed the mockups
   (text button on the project's pages and sessions, the tree icon alone in the
   active look on the orchestrator's own page, as both orchestrator mockups). A
   link, not a button (it navigates). Not on phones (the mobile mockups have
   none; the drawer's row has it).
7. **10:35 — Recognising the orchestrator's tool calls.** Context: the Claude
   Code driver records `name` = the ACP kind, and an MCP tool's title is its raw
   name; the protocol gives no label. Choice: match the title (then the name) on
   the protocol's `ORCHESTRATOR_TOOL_OPS` with a server prefix (`__`, `: `,
   `.`), and label them in the web. Revert: remove `useToolLabel` from the block
   (the title shows again).
8. **10:36 — What a spawned row shows.** The brief lists an agent badge and the
   branch; SPEC and both mockups draw the glyph, the title and the state.
   Followed the mockups; the agent and the branch are in the row's tooltip.
   Revert: add them to `SpawnedRow`.
9. **10:37 — A spawn block starts expanded and stays visible when its turn
   folds** (it is not a "step"): it is the orchestrator's main output and its
   rows are live.
10. **10:38 — Glyphs of a row** come from `spawnedWorkerStatus` (label, tone, in
    progress): spinner while in progress, message icon for "Needs your input",
    the check circle for success, an 8px dot for the other states waiting on
    someone, a cross for failures, the idle circle otherwise ("Archived",
    "Removed"), as V2Conversation.html draws them.
11. **10:40 — An orchestrator session's tab** carries the orchestrator badge and
    is titled "Orchestrator" (`SESSION_ROLE_LABELS`), as the mockup's tab; the
    fixtures give the session no title (the sample-content test forbids the
    product name, which is the same word).
12. **10:41 — Fixtures stay out of the shared cctf-2 stream.** Options: add the
    orchestrator session to the shared samples; feature-local sessions served by
    the mock API (as the composer's). Choice: feature-local. Reason: stream keys
    are unique, and the shared stream is every feature's sidebar. Consequence:
    the chat screenshot has no violet dot; the tests cover it with a stream that
    lists the orchestrator.
13. **10:42 — Where the top-bar dot reads from.** The stream only on pages that
    hold it, the list the sidebar polls on session pages. Found by the board's
    test: polling on a project page filled the board's fallback list and hid
    "This project does not exist".
14. **10:43 — Folding a long message**: 4 lines on desktop, 3 on phones (the
    mockups), measured (`scrollHeight`), with "Show more" only when the text
    overflows; the author leads the first paragraph (`AgentText`'s new `lead`).
15. **12:50 — A worker whose start failed** (#37's final "Worker start" rules,
    after my stacking base): the server fails the worker session and sends its
    parent a `worker_waiting` notice with reason `failed`. No new view was
    needed: the row reads `spawnedWorkerStatus` ("Failed", red cross) and the
    notice is the waiting line ("… failed"). Added to the fixtures and the
    tests. Revert: n/a.
16. **13:25 — A first prompt with files waits for the new session's runner**
    (review r4898466703). Context: the server takes attachments only once the
    sandbox's runner announced `prompt.attachments` (409 before), and the
    session the home just created has no runner yet. Options: retry the POST on
    409; wait for the runner via the session's stream; poll
    `GET /api/sessions/:id`. Choice: poll (250 ms doubling to 2 s, at most 3
    minutes) until the session is past `provisioning` with
    `sandbox.runnerConnected`, only for a prompt with files, with a status line,
    stopped when the home is left. Reason: a 409 also means "this runner cannot
    take files", which a retry would hide; the stream would be a second one for
    a few seconds. A text-only prompt is posted at once (the server queues it).
    Revert: drop the `wait` stage in `OrchestratorHome` (cold starts with files
    then answer 409).
17. **13:30 — Edits during the first send** (review r4898466710). Options: lock
    the draft until the send resolves; carry later edits over to the chat
    composer. Choice: lock (text, files and their chips, suggestions, settings)
    and give it back with the focus on failure. Reason: the chat's composer
    belongs to the session page, which has no way to receive a draft; the lock
    lasts the time of two requests (or of the runner wait for files). Revert:
    drop `disabled={sending}` in `OrchestratorHome`.
18. **13:30 — The home in step with its session** (reviews r4898466714,
    r4898466717). The home is drawn from its loaded data whatever a refresh
    does; it stays up while it holds an unsent draft even when a refresh names a
    session; and the page reads the home again when the project stream shows the
    orchestrator terminal or no longer lists it (archived, deleted, or beyond
    the stream's 500 newest, where one extra read is harmless). Revert: the
    `draftHeld` state and the `ended` effect in `OrchestratorPage`.
19. **13:30 — One lookup per absence of a spawned worker** (review r4898466721):
    the cached `GET /api/sessions/:id` answer is removed whenever the stream
    lists the worker again. Revert: the effect in `SpawnedRow`.
20. **13:46 — Never send the first prompt under settings the composer does not
    show** (review r4898529620). Context: `POST /api/projects/:id/orchestrator`
    returns an existing session as it is. Options: apply the composer's settings
    to it (`POST /api/sessions/:id/config`, refused with 409 until its runner
    started); send anyway; stop and show the session's settings. Choice: compare
    driver, model, effort and approval mode with what was asked; on a difference
    send nothing, keep the draft, put the session's settings in the composer and
    say so; sending again accepts them (they can be changed in the chat).
    Revert: the `settings` stage in `OrchestratorHome`.
21. **13:52 — Waits and reads bounded by what the user sees** (reviews
    r4898529634, r4898529638, r4898529640, r4898529646). The runner wait cancels
    its check in flight when the home is left or at the deadline, and ignores an
    answer that arrives after either (`apiJson` gained an optional abort signal:
    a shared file, backward compatible); a successful send cancels a home read
    still in flight before publishing the session; the page also watches the
    open orchestrator session's own status (its chat's stream), not only the
    project stream, which lists the newest sessions only; the spawned block
    (mounted while folded) resets a worker's lookup when the stream lists it
    again, and a lookup no row shows is dropped (`gcTime: 0`). Revert: each is
    one change in `wait-for-runner.ts`, `OrchestratorHome`, `OrchestratorPage`,
    `SpawnedAgents`/`queries.ts`.

22. **14:15 — Recheck settings after runner readiness** (review r4898595921).
    Another tab can change the session while the first prompt waits to send its
    files. The readiness response already includes the current settings, so the
    home compares them there and uses the existing draft-preserving
    confirmation. A separate GET would add a round trip for the same check. To
    revert, remove the settings comparison after `waitForRunner`.
23. **14:15 — One chat EventSource per tab** (review r4898595924, supersedes
    decision 3). Two streams per chat can fill the browser’s HTTP/1.1
    connections with three tabs open. The chat keeps its session stream and
    shares the sidebar’s five-second scoped poll for project data. The page also
    polls the home if the session falls outside that list so deletion remains
    detectable. Multiplexing the project and session streams would require
    changing the server endpoints. To revert, restore the project-stream
    subscribers in the orchestrator chat and sidebar and remove the home
    fallback interval.

24. **14:38 — Rebase onto the merged backend.** The final review fixes
    originally ran against an older base. Replay the PR commits on `8f6d7b81`
    and keep the shared DTOs and routes. A separate compatibility change would
    duplicate contracts the frontend and backend already share. The range-diff
    identifies the matching commits on the previous PR head (`26e41da`) if the
    rebase needs to be undone.

### 2026-12-12 15:28 CET — PR #66 (Automations and Artifacts pages): worker decisions

1. **2026-12-12 11:04 CET.** The navigation reference shows global entry points
   and no project picker design. Considered project routes linked from each
   project and dedicated sidebar destinations with a picker. Chose global
   destinations scoped by a project picker, with the first active project as the
   default. This keeps the mockup's entry positions and supports archived
   projects. To change it, pass scope in the routes and use the sidebar's
   project context.
2. **2026-12-12 11:06 CET.** The artifact language distinguishes saved outputs
   from workspace Files. Considered a section inside Files and an independent
   tab. Chose the existing side-panel extension with an Artifacts tab so the
   workspace tree and saved files have independent actions. To change it, move
   the scoped list into an existing panel and remove the tab registration.
3. **2026-12-12 11:08 CET.** Schedule timings and cron text have different
   sources. Considered using browser-computed preview times and using the
   protocol with server preview. Chose client validation and wording from
   protocol-parsed fields, and authoritative timestamps from the server. To
   change the wording, update the formatter using the protocol's parsed fields.
4. **2026-12-12 11:10 CET.** The project worker driver is an inheritable choice,
   so named driver overrides and project defaults have different lifetimes.
   Considered copying the current driver into every new automation and sending
   an empty agent choice for the default. Chose inheritance so future project
   changes apply automatically. Editing with the same driver preserves stored
   choices. An explicit driver change discards model and effort tied to the old
   driver. To change it, send the resolved driver explicitly on creation.
5. **2026-12-12 11:17 CET.** The artifact list endpoint filters by project and
   session. Considered filtering only loaded pages and reading successive
   metadata pages during filename search. Chose the latter to find older
   matching files. The query stays paged for ordinary browsing, and clearing the
   search stops requesting later pages. When the API gains a name filter, send
   the term with the query and let the server page matches.

6. **2026-12-12 11:21 CET.** The full gate caught the shell test’s fixed list of
   side-panel labels. Considered extending the fixed list and deriving the order
   from the test’s registered tabs. Chose the latter to test each registered
   switch and its order when features are added. The test still checks the
   example tab’s exact accessible badge label and toolbar behavior. To revert
   it, restore the fixed list with every installed tab.

7. **2026-12-12 14:50 CET.** The merged #61 contract separates wall-clock
   schedule fires from admitted run starts. Considered disabling Run now in the
   browser during the cooldown and handling the server’s conflict. Chose server
   feedback because the latest history row may be a skip and the UI has no
   authoritative last-admitted timestamp. The cron description also accounts for
   the literal wildcard rule. If the API drops the cooldown contract, remove the
   reason and error mappings. The preview always displays scheduler timestamps.

### 2026-12-12 15:42 CET — PR #49 (GitHub pull request sync): worker decisions

All on 2026-12-12, Europe/Paris. Nobody could be asked.

1. **09:32, pull request creation is left to D2.** Context: the protocol PR's
   table assigns `POST …/pull-request` and `pull_request.requested` to "GitHub
   sync"; the brief assigns them to the parallel PR and the D2 brief says so
   too. Options: implement both here; implement neither. Choice: neither, plus
   `link()`. Reason: two PRs opening pull requests would collide. Revert:
   nothing to revert.
2. **09:33, one row per session, lists as `jsonb`, a separate table for
   actions.** Options: child tables for commits, checks and reviews; `jsonb`
   columns. Choice: `jsonb`, bounded by the DTO's limits. Reason: each sync
   replaces them whole, they are read whole, and one row keeps the copy and the
   board's inputs atomic. Revert: a migration that splits them.
3. **09:34, ETags are stored and decide the write; they are not sent after a
   restart.** Context: "sync bookkeeping (ETags…)" and "conditional requests".
   The git host client already revalidates every `GET` from an in-memory cache
   holding the answers. Options: (a) leave ETags there only; (b) also store them
   and use them to tell that the copy is current; (c) send stored ETags as
   `If-None-Match` after a restart. Choice: (b), through an optional
   `onValidator` on the provider's calls. Reason: (c) needs the answer a 304
   does not carry, so every read operation would have to return "not modified"
   and the copy would have to be rebuilt from Postgres per part, pagination
   included, for a saving of six requests per pull request per restart. Revert:
   drop `onValidator` and compare the copy by content (`sameCopy` already does
   when ETags are missing).
4. **09:35, a dispatcher pass plus one job per session.** Options: a pg-boss
   cron (one minute granularity); self-rescheduling jobs (a chain that breaks
   loses a pull request); rows with a due time and a pass that claims them.
   Choice: the last. Reason: Postgres says what is due after any crash, and a
   claim with a lease cannot be lost or doubled. The pass is a timer like the
   sandbox monitor. Revert: none wanted.
5. **09:36, the git host says where a repository lives.** Context: a session's
   URL may name another forge with the same owner and name. Options: a new
   `ORCH_` variable for the web host; derive it from the API URL; ask the host.
   Choice: the first read calls `getRepository` and compares the host of its
   answer with the session's URL. Reason: no configuration, works for github.com
   and Enterprise Server, costs one request per session. Revert: replace
   `onSameHost` by a configured host.
6. **09:37, a pull request whose page is not `https` is not linked.** Reason:
   `SessionSummary.pullRequest.url` cannot carry it; a made-up URL would be
   worse. It is recorded as a sync error. Revert: relax the protocol's schema.
7. **09:38, discovery takes open pull requests only, the newest.** Reason: the
   protocol says "an open pull request"; a branch name can be reused by a later
   session, and a merged pull request of an earlier one must not be linked to
   it. When the linked one is closed or merged and a sync is asked for, the
   branch is searched again (see decision 28). Revert: `state: 'all'` in
   `readHost`.
8. **09:39, then 10:33: the toggles are not stored by this PR.** First choice:
   four boolean columns, defaults at creation, `PATCH` handled here. At 10:33
   the orchestrator decided that #42 owns the storage (`sessions.automation`
   jsonb), the defaults and the `PATCH`, and merges first. Done: all of that
   removed; `automationOf(session)` is the one place that reads the column; the
   migration adds it with `ADD COLUMN IF NOT EXISTS` and #42's definition,
   marked for deletion. Revert: nothing here.
9. **09:40, toggles are evaluated at each reading, each action once per key.**
   Context: "when checks go from running to failed". Options: act on the
   transition only; act on the state, once per head. Choice: the state. Reason:
   a transition missed (server down, toggle off at that moment) would never be
   acted on, and switching the toggle on with a red pull request is expected to
   fix it. Revert: compare with the previous `checks_state` in
   `decideAutomation`.
10. **09:41, the CI prompt waits until no check runs.** Reason: it names every
    failure, and the three attempts are not spent on partial pictures. Cost: a
    check that never ends holds the prompt. Revert: drop `!pr.checks.pending`.
11. **09:41, conflicts are fixed under the CI toggle**, as the protocol's
    decision 11 says, with their own source and counter.
12. **09:42, review comments: all of them, and reviews that ask for changes.**
    See "Protocol gaps", 2. Revert: filter in `reviewItemsOf`.
13. **09:43, "Archive on merge" does not archive a stopped session.** Context:
    the brief says each action "never fires for a stopped or archived session".
    Options: apply it to prompts only (a stopped session cannot take one
    anyway); apply it literally. Choice: literally. Consequence worth knowing: a
    user who stops a session to free its sandbox and merges later keeps it in
    the sidebar. Revert: remove `!stopped` in `decideAutomation` (one line, one
    test).
14. **09:44, `autoFixInProgress` is projected from the log on the bus signal,
    not inside the ingest.** Options: a hook in `EventLogService` (exact, but a
    shared hot path that three parallel PRs touch); re-read on `session.events`,
    and at every pass. Choice: the second, only for sessions with a fix in
    flight. Cost: the card lags the event by a quarter of a second; a lost
    signal by up to 5 s. Revert: call `projectAutoFix` from the ingest.
15. **09:46, `GET …/pull-request`: 501 without a git host, 404 without a pull
    request.** Reason: the brief asks for "not configured", and the panel can
    tell the two apart. The ownership check comes first.
16. **09:47, webhook: 5 MB, JSON only, matched by number, head commit or
    branch.** Reason: the body must be read to check it, so its size is what an
    unsigned request can cost; GitHub's cap is 25 MB but the events read here
    are small. A delivery too large is refused and polling covers it. Revert:
    `GITHUB_WEBHOOK_MAX_BYTES`.
17. **09:52, the `pull-request` frame is sent on connect, on its signal, and
    checked every 10 s on servers that have a git host**, and only when it
    differs from the last one sent.
18. **09:55, one clock.** Every stored time and every due time comes from
    Postgres `now()`, never from the process.
19. **10:02, an App without `Checks` or `Commit statuses` permission.** Found
    while writing the test: the failure is a 422 on the token request, not
    a 403. That part is left out (checks read `none`), logged, and asked again
    after 30 minutes instead of at every sync, which would spend an App request
    each time. Only a refused permission is tolerated; another 422 fails the
    sync.
20. **10:09, a request that arrives during a read is not lost** (found
    re-reading the code): a webhook delivery or a toggle change that lands while
    GitHub is being read makes the row due again, also when that reading found
    the pull request closed. A test fails without it.
21. **10:21 and 10:50, rebased onto `main`** (first at `161a9b9`: #21, #28, #31,
    #34, #36; then at `b568742`: #40, #43, #46). Conflicts in `schema.ts`,
    `database.ts`, `app.module.ts`, `server.ts`, `apps/server/README.md`,
    `docs/protocol.md`: both sides kept. `projects-migration.int.test.ts`:
    `main`'s version taken. Before the second rebase the local commits (nothing
    was pushed) were regrouped into three, so each shared file is resolved once.
22. **10:26, finished sync jobs are removed after an hour.** The queue's default
    keeps them a week; a pull request with running checks is read four times a
    minute.
23. **10:29, capability gates in the runner gateway.** The server checks the
    runner's capabilities when it stores a prompt, but a runner can be replaced
    by an older one before it takes it. The gateway now refuses to deliver, as
    it does for attachments. A test fails without it. The condition is written
    as #42 writes it (`reviews` implies `prompt.source`), so the two merge by
    taking #42's block.
24. **10:37, a toggle change is noticed by the dispatcher, not announced by the
    session API.** Context: with the `PATCH` in another PR, how does a toggle
    that was just switched on act at once, also on a merged pull request that is
    no longer read? Options: a call from the `PATCH` into the sync (an edit of
    #42's code at the final rebase, and one more thing to remember for any later
    writer); a bus signal; let the dispatcher compare. Choice: each row
    remembers the toggles a sync was last asked for (`automation_seen`); a pass
    makes due every row whose session's toggles differ, in one statement.
    Reason: no coupling, works whoever writes the column, each change is noticed
    once. Cost: up to 5 s. Revert: drop `noticeToggles` and call `requestSync`
    from the `PATCH`.
25. **10:43, an activity route after all.** First choice (09:45): none, since
    the protocol says the section needs no route. The orchestrator's message
    lists "PR detail and activity routes" as this PR's. Choice:
    `GET /api/sessions/:id/activity`, the protocol's own function over the
    stored events, reading only the event types the section uses. Revert: delete
    `session-activity.service.ts` and the route.
26. **10:40, pull request changes: one function, one call site.** Asked by the
    orchestrator for #42. `pullRequestChanges` detects them against the locked
    row; the copy is written before `announce` is called, so a listener reads
    the pull request as it is; `link()` goes through the same two functions and
    returns what to run after the commit.
27. **Text from GitHub in prompts.** Check output and review comments are
    written by people outside the product. They are redacted for known secrets,
    cut, and introduced to the agent as data; that reduces, and does not remove,
    what a hostile comment can do. Review comments reach the agent only with the
    toggle on.
28. **11:06, a merged pull request does not end the search (review comment on
    `pull-request-sync.service.ts`).** Context: the reviewer pointed out that
    with "Archive on merge" off a worker can go on, on the same branch, and get
    a second pull request; its opening webhook matched the session and asked for
    a sync, but only a `closed` row made the sync search the branch, so the
    merged pull request was reread and the new one never linked. Real. Options:
    search on every sync of a merged row; search only when a webhook names the
    branch. Choice: search whenever the linked pull request is no longer open
    (one conditional request per such sync, and those only happen when something
    asks). Reproduced first: the reviewer's scenario timed out waiting for the
    second pull request. Now it is linked, shown on the board, and prompted for
    its failing checks; a merged pull request without a successor stays linked.
    Revert: none wanted.
29. **11:12, a superseded reading acts on nothing (review comment on
    `pull-request-sync.service.ts`).** Context: `getPullRequest` reads failing
    head A; a push to passing head B is announced by a webhook while the other
    calls are in flight; the row already had the newer request, and the sync
    still stored and recorded a CI fix for A before it looked at the request
    time. Real: a prompt cannot be taken back, and the worker would be told to
    fix a branch that is green. Options: drop the whole reading; store the copy
    and skip every automatic action (link command, prompts, archive). Choice:
    the second; the reading is a true observation, only acting on it is unsafe,
    and the row is read again at once. Reproduced first: the reviewer's sequence
    stored a prompt for A. Revert: none wanted.
30. **11:13, the rate-limit deadline is a column (review comment on
    `pull-requests.service.ts`).** Context: after a rate limit, the row's future
    `next_sync_at` was the only backoff that survived a restart, and a signed
    delivery overwrote it with `now()`; the restarted client has no memory of
    the limit, so GitHub was asked before its reset. Real (reproduced: one
    request reached the fake host). Choice: `pull_requests.not_before`, set when
    a read is refused for a rate limit and cleared by the next read that is
    answered; `requestSync`, the toggle notice, the end of a fix and the sync's
    own "read again" all use `greatest(now(), not_before)` and still record the
    request. Known limit: the deadline is per row; after a restart each other
    pull request of the same installation learns the limit from one refused
    request of its own. Revert: drop the column and the `greatest`.
31. **11:14, automatic commands wait for a runner that can take them (review
    comment on `runner-gateway.ts`).** Context: my gateway gate rejected a
    prompt with a source, or the link command, for a runner that had come back
    without the capability; the projection then ended the fix, but the action
    record had already consumed the failing head or the comment, so the next
    capable runner never got it. Real: my own test asserted that loss. Options:
    release the action records on a pre-delivery refusal (the gateway and a
    runner's own rejection look the same in `runner_commands`, and a wrong guess
    loops); defer. Choice: defer. The command is neither sent nor settled and
    waits in the outbox; the fix stays "on its way", so nothing else is sent
    meanwhile, and nothing is lost. Cost: it can be delivered late, like any
    prompt stored while a runner is away. Reproduced first: both commands were
    `rejected`; now the next capable runner gets each once. Revert: settle them
    as rejected again.
32. **11:18, rebased a third time**, after #35 (notifications), #39, #44 and #48
    landed and GitHub would have reported a conflict (`app.module.ts`,
    `database.ts`, `server.ts`: both sides kept). Pushed with
    `--force-with-lease`. The notifications backend is now on `main`; raising
    `ci_failed` and `pr_opened` stays a follow-up.

33. **11:55, terminal transition discovery.** Round two reproduced a merge
    delivery and a successor opening that both reach a single queued read.
    Options were another host lookup inside that read or one immediately due
    pass. The follow-up pass reuses branch discovery, preserves the terminal
    observation, and then stops if there is no successor. Revert by removing the
    immediate schedule on open-to-terminal transitions.
34. **11:55, poll on pending checks even when the aggregate is failing.** A
    quiet PR with failed and running checks reproduced a five-minute wait. The
    scheduler now consumes the full pending-check flag while the board keeps
    displaying the combined state. Revert by switching the scheduler back to the
    aggregate.
35. **11:55, retire stale prompts before their first delivery reservation.** A
    capable replacement runner received an old CI fix after the new head was
    stored. Options were rejecting any pending command on change or fencing
    retirement against delivery. The gateway now persists its first reservation,
    and sync retires an obsolete pending prompt and releases its deduplication
    records only if that reservation has never occurred. This keeps
    acknowledgement and replay semantics for already reserved commands. Revert
    the retirement and reservation together.
36. **12:10, rebase and wire the review backend.** Rebased on `195be076` with
    notifications (#35), reviews (#42), and the Info panel (#45). The review
    backend owns settings. Sync uses the same creation-lock order as manual
    review and defers review effects from superseded snapshots until a fresh
    read. Completed built-in reviews use a local validator so a new verdict
    changes the PR copy without a host ETag change. The orchestrator assigned
    migration `0012-pull-requests`, after #47. To revert the integration,
    restore the default review adapter and remove the lifecycle hook and
    combined projection together.

37. **12:27, preserved the gated head after a disjoint main update.** PR #51
    landed while the gate ran. It changed only web files, with no path overlap
    with #49. I kept the verified head for the final review. The merge trial
    verifies the combined tree.

38. **12:44, rebase after #47 merged.** Main at `b475a8ad` added credentials and
    PR creation at the same service, controller and test paths. Options included
    one combined service or retaining each lifecycle in its own service. I kept
    creation and sync separate and linked their writes in one transaction.
    Migration 0012 adopts existing links from 0011, and creation
    acknowledgements keep their existing downgrade handling while sync-generated
    links wait for a capable runner. To revert the handoff, remove the snapshot
    write and backfill together and restore the original creation paths.

39. **12:55, rebase after #37 and #54.** Main at `a7877a2b` changed the
    planned-routes table and added two prompt-source variants. I kept the new
    routes in that table, moved the implemented PR detail route into the live
    API table, and reused `isAutoFixSource` to keep GitHub automation fencing
    scoped to automatic fixes. This preserves the existing dispatch path for
    other prompt sources. Reverting the compatibility change requires reverting
    the protocol additions as well.

40. **13:05, kept the gated head after #50 landed.** The new runner
    implementation merged during the gate. A Git three-way merge check against
    `cd9973eb` reported no conflicts. The gate identifies the tested SHA and the
    merge trial covers the combined tree.

41. **13:30, adopt the creation table in place and consolidate the endpoints.**
    The queued integration guidance called for one pull request service, one
    controller and one link table. I considered copying and removing the legacy
    table or extending it in place. The migration renames and extends the
    existing table, which preserves its rows, key and cascade. Creation keeps
    its per-request admission and reply behavior, while sync and creation share
    the link, lock order and stored snapshot. The orchestrator reassigned the
    migration to 0013 after #58. Migration down restores 0011’s link table
    shape. Reverting the service consolidation requires restoring the
    corresponding DI and route wiring.

42. **13:42, publish against current main with the migration dependency
    recorded.** PR #58 was still open at the push. I used the verified rebase
    and recorded that #58 must merge first. A merge of #58 may require another
    rebase because it touches shared server files.

43. **14:04, integrate merged #58 after the unification review.** Rebased the
    approved `e49a67ca` series onto `08d3dafb` with #58 and #56. The hand
    resolution kept both sets of providers and schema entries, ordered
    migrations 0012 and 0013, preserved #58’s orchestrator dispatch ahead of
    #49’s review and automatic-fix cases, and kept the live routes in the
    protocol reference. The PR sources, migration and three integration files
    are byte-for-byte identical to the approved head. Before this rebase, the
    combined tree had conflicts in those five shared files.

44. **14:17, keep the orchestrator's session lock after joining PR summaries.**
    The first post-rebase gate failed in both orchestrator integration suites.
    PostgreSQL rejects an unqualified `FOR SHARE` on a query with an optional PR
    row. I considered a separate query and a table-qualified lock.
    `FOR SHARE OF sessions` keeps the existing authorization lock and reads the
    summary in the same statement. Reverting the scoped lock requires removing
    the outer join from that locking query.

45. **14:31, retain the tested head after #59 landed.** The gate ran against the
    #58 rebase. I considered rebasing again and retaining the exact gated head.
    A three-way merge check against `dfa68a11` succeeded, so I retained the
    gated head for the merge trial to verify the combined tree. A later rebase
    would require a new gate.

46. **14:38, rebase after #60 made the PR conflict.** GitHub reported a
    conflict, and a three-way merge identified `ARCHITECTURE.md`. I kept main’s
    precise redaction rules and the PR’s webhook notes. The rebase preserves the
    other ten patches and applies the documentation patch against the revised
    text. Reverting the documentation resolution requires recording the webhook
    behavior elsewhere.

47. **14:51, resolve the rebase after #61 and #55 landed.** GitHub reported
    conflicts as `96de1344` was pushed. I kept #61’s `ProjectSettingsInput`
    database type and project notes, kept the PR endpoints in the live route
    list, and removed the duplicate planned PR detail row. The unified PR schema
    and migration stay intact. The patch can be rebased again by preserving both
    the project settings type and the merged route list.

48. **15:13, retain the tested tree after #67 landed.** The newest main commit
    `ee112626` changes the shared decision and progress logs. I kept the tested
    head after the three-way merge check and GitHub both confirmed it merges
    cleanly. A later rebase would require rerunning the gate.

### 2026-12-12 16:05 CET — PR #68 (runner artifacts and automation prompts): worker decisions

- 2026-12-12 15:01 CET (Europe/Paris). Server compatibility. Considered gating
  on an attach field or letting the upload route answer. Used the route's result
  because no artifact negotiation field exists. Gate the command on an explicit
  marker if a future protocol adds one.
- 2026-12-12 15:02 CET (Europe/Paris). Retry integrity. Considered rereading the
  path, retaining the file in memory, or using a disk snapshot. Chose an
  unlinked file to preserve identical bytes across attempts with bounded memory.
  Replace the snapshot implementation if another bounded immutable source
  becomes available.
- 2026-12-12 15:02 CET (Europe/Paris). Overlapping commands. Considered queuing
  requests or returning a busy response. Chose a busy response to bound both
  staging and upload work and give the caller a clear retry path. A bounded
  cancellable queue can replace the admission check.
- 2026-12-12 15:02 CET (Europe/Paris). Runner restart. Considered journaling
  pending uploads or applying the ordinary tool and event lifecycle. Used the
  existing lifecycle because the protocol makes the server row authoritative and
  the sandbox terminates interrupted turns. A persistent upload queue would
  require saving pending requests and snapshots across process restarts.
- 2026-12-12 15:34 CET (Europe/Paris). Prefixed server URLs. Considered making
  the route relative to a normalized directory URL or appending it to the
  configured base. Chose appending to match the Git credential broker and
  preserve the proxy mount. Revert the join and its regression test together if
  the protocol switches to an absolute upload URL.

### 2026-12-12 16:27 CET — PR #64 (gateway frame budget and runner link closing): worker decisions

- **2026-12-12 13:52 CET. Pause or close at the budget.** Options: close with
  `protocol_error`, after which the runner reconnects and resends, so an honest
  runner on a slow database would loop; or pause and resume, so the backlog
  backs up through TCP into a runner that already throttles on its write buffer.
  Chose pausing: it bounds memory without punishing slowness. Revert: call
  `closeWithError` instead of `pause` in `throttle`.
- **2026-12-12 13:53 CET. Hold strings, not buffers.** A text frame from `ws`
  can be a view into a larger socket chunk or an 8 KiB pool slab, so keeping it
  as a `Buffer` could keep more memory alive than its counted size. Frames are
  decoded at receipt as before and counted in UTF-8 bytes (at most twice that on
  the heap). Revert: keep the `Buffer` in `HeldFrame` and decode in the queued
  task.
- **2026-12-12 13:54 CET. The server-wide limit pauses every runner.** The
  alternative was pausing only the runner whose frame crossed it, which lets
  each other runner add a frame. Pausing all gives a tighter bound. The total
  default (128 MiB) is above `ORCH_MAX_SANDBOXES` (5) times 16 MiB, so with the
  defaults one runner never pauses the others. Revert: pause only `connection`
  in `throttle`.
- **2026-12-12 13:55 CET. A paused runner is not counted as dead.** The server
  stops reading, so its pongs wait in the socket. The options were terminating
  it after 45 s, which means reconnect churn during a long stall, or exempting
  it and restarting its clock at resume. Chose the exemption: a paused runner
  holds at most its budget. Revert: drop the `paused` check in `pingAll`.
- **2026-12-12 13:56 CET. Defaults.** 16 MiB per connection (the review's
  suggestion, two maximal frames), 1024 frames, 128 MiB and 16384 frames per
  server. Revert: change the zod defaults and the documented values.
- **2026-12-12 14:04 CET. How the gateway learns a sandbox ended.** Options:
  `SandboxesService` calls the gateway directly, which is circular because the
  gateway depends on it; a periodic sweep only, up to 15 s late; or a bus signal
  plus the sweep plus a check at `hello`. Chose all three. The signal is
  immediate on one instance, the sweep covers lost signals and other instances,
  and `hello` covers the window between the token check and registration (that
  check is now #58's). Revert: remove the `sandbox.ended` subscription and
  publications and `revalidate` (leave #58's `hello` check).
- **2026-12-12 14:05 CET. Error code `unauthorized`.** The alternative was a new
  code (`sandbox_ended`). The runner handles every code the same way (logs,
  reconnects), and its reconnect then gets 401. The existing code says what is
  true, that the token no longer authenticates, with nothing to add to the
  protocol. Revert: change the code string.
- **2026-12-12 14:06 CET. `workspace_unavailable` for an ended session.** The
  alternative was `runner_unavailable` (503), which the web app explains as "No
  runner connected. Files appear when it reconnects", false for an ended
  session. 409 `workspace_unavailable` ("detached from it") fits, and the review
  suggested it. Revert: remove the check in `WorkspaceController.request`.
- **2026-12-12 14:07 CET. The existing stop test.** Its late-event check needs
  the stopped sandbox's connection, which is now closed. It now asserts the
  stronger guarantee: closed, and a reconnect refused. Ingest still answers
  `session.closed` for a terminal session, and the ownership tests cover it for
  another sandbox's session.
- **2026-12-12 14:35 CET. #58's orchestrator test.** It asked tool requests of
  an ended orchestrator over its runner connection. Options: keep that
  connection open for orchestrator requests (which undoes SEC-15 for exactly the
  sessions whose tools act on other sessions), or test the server's refusal
  without the connection. Chose the latter. The test expects the close, then
  sends the same requests to `OrchestratorToolsService.handle` and expects the
  same answers. Revert: restore the `lead.ask` loop, which needs the connection
  open again.
- **2026-12-12 14:40 CET. Merge, not rebase, after the push.** `main` gained #59
  and #60 once the branch was pushed. Merged `origin/main` into the branch
  instead of rebasing, to avoid a force-push. Revert: not applicable; this only
  shapes the branch history.
- **2026-12-12 15:05 CET. Handshakes and the budget (review).** Options: charge
  a `hello` but release it when its socket is retired, which is wrong because
  its handler still holds the frame; cap replacements per sandbox, a new limit
  to tune; or not read a replacement until the writes it would wait for settle,
  with one wake-up per sandbox for the current socket, as the reviewer
  suggested. Chose the last: nothing is read that could not be handled, and
  replacing the socket again adds no waiter. A legitimate runner's handshake
  takes no longer, since its `hello` waited for those writes already. It also
  stopped reading a new connection while the server-wide budget was spent; the
  next decision replaced that. Revert: remove `gate`, `writesSettled` and the
  gate check in `onConnection`.
- **2026-12-12 15:16 CET. A reserve for runners with no backlog (review).**
  Pausing every runner at a spent total made a healthy runner's stop miss its
  deadline and record possible loss. Options: exempt some message types (needs
  parsing before counting), or let a connection that holds nothing always be
  read, one frame at a time, as the reviewer suggested. Chose the reserve: the
  total then bounds memory up to one extra frame per connected runner, and a
  sandbox's stalled ingest no longer slows anybody else's stop or handshake. It
  replaces the rule from the previous entry that kept new connections unread
  under a spent total. Revert: drop the `hold.frames === 0` clause in
  `InboundBudget.allows` and pause every connection in `throttle`.
- **2026-12-12 15:52 CET. What a replacement waits for (review).** A `hello`
  whose command delivery waited on a locked row was not a tracked write, so
  replacements entered the same wait, each holding a database connection.
  Options: track only the delivery (`dispatchPrompt`, `settle`), which fixes the
  reported path and leaves the next one open; or track all a retired connection
  was still handling (its queue) as the sandbox's work in progress. Chose the
  queue: it covers every handler, and a new `hello` waited for that connection's
  ingests already. Revert: drop the `trackWrite` call in `retire`.

### 2026-12-12 17:05 CET — PR #62 (bounded session history): worker decisions

- 2026-12-12 13:06 CET. For REST and SSE reads, considered sending a single
  oversized event or advancing with a marker. Chose a 4 MiB ceiling and a marker
  at the original seq and timestamp so readers can keep advancing within a
  bounded page. The setting can lower the ceiling, and reverting the page code
  restores count-only reads.
- 2026-12-12 13:08 CET. For quota accounting, considered repeated aggregate
  queries or stored event sizes and a locked session counter. Chose the counter
  with a 64 MiB default to avoid rescanning history on ingest. Operators can
  tune the budget, and the migration's down path removes the derived fields. The
  upgrade rewrites the event table to backfill its stored size column.
- 2026-12-12 13:14 CET. For quota exhaustion, considered rolling back the whole
  batch or persisting its fitting prefix. Chose the prefix and a server-owned
  failure marker to preserve history already accepted by the transaction. The
  existing session-close response stops the runner's affected runtime while
  keeping its connection available for other sessions. Reverting the quota
  enforcement removes this termination path.
- 2026-12-12 13:17 CET. Rebased onto `e2913be5` before the complete gate. The
  change since the baseline is confined to the web composer. The baseline and
  pre-rebase commits remain identifiable in the run log.

- 2026-12-12 13:40 CET. Review identified that failure closed the runner session
  and left a container occupying a slot. Considered updating the sandbox from
  ingest or enqueuing a stop check. Chose the durable stop job to retain the
  sandbox-first lifecycle lock order, and reused the monitor to retry removal.
  Reverting the follow-up drops this cleanup intent.

- 2026-12-12 14:03 CET. Rebased onto `08d3dafb` after GitHub reported a merge
  conflict. The conflict resolutions retained the project-orchestrator
  documentation and migration registration alongside the history limits. The
  previous verified head is `9d0ef2d`.

- 2026-12-12 14:40 CET. Rebased onto `8f6d7b81` after the sandbox authentication
  change conflicted with the history-budget wording. Kept both descriptions. The
  prior verified head is `51bf7a8b`.

- 2026-12-12 16:05 CET. Rebased onto `49bb8d40` for GitHub pull request sync.
  Resolved the stream documentation by combining the pull-request snapshot
  description with the byte-bounded replay description. Kept both behaviors in
  the replay loop and kept migration `0013-pull-requests` before
  `0014-history-budget`. The previous verified head is `15ff41fc`.

- 2026-12-12 16:31 CET. Rebased onto `d19cc512` for the runner-frame bounds.
  Kept both sets of limits in the server README and Compose. Reused the
  sandbox-end signal after a budget-retirement transaction so the gateway closes
  the runner link when the whole sandbox ends. The prior verified head is
  `946a3150`.

### 2026-12-12 17:30 CET — PR #71 (project scripts, environment and command cues in the runner): worker decisions

- 2026-12-12 15:03 CET — Older-server compatibility. Considered treating any 404
  as an empty environment or requiring the new endpoint on every server. Chose
  to accept only Nest's missing-route response for attaches without scripts so
  an M1 authorization or lookup failure still blocks startup. Remove this
  fallback when older servers leave the compatibility window.
- 2026-12-12 15:06 CET — Recovery. Considered a separate execution journal or
  checkpointing script events. Chose the existing event log and checkpoint,
  which keep Setup progress aligned with the timeline and avoid persisting
  output in recovery metadata. Reverting would require a replacement durable
  source of script progress.
- 2026-12-12 15:07 CET — Output ordering. Considered combining two captured
  pipes or merging the file descriptors before the shell exec. Chose the merge
  so stderr and stdout keep write order and the actual shell receives the
  original command as a single unchanged argument. Separate pipes would
  reintroduce read-order interleaving.
- 2026-12-12 15:08 CET — Interrupted Cleanup. The protocol's outcome description
  suggests rerunning interrupted steps, while the Cleanup section says a crash
  runs no Cleanup. Chose to close the open event on reload and finish the detach
  without executing scripts. Resuming Cleanup would require coordinating the
  remaining budget with the server.
- 2026-12-12 15:14 CET — Legacy runtime state. Kept the default workspace
  fallback for attached records without a stored work directory. Removing the
  fallback would require a migration or rejecting those records.
- 2026-12-12 15:20 CET — Driver-owned variables. Considered making project
  values override existing driver controls. Kept the controls' precedence so
  Codex continues to use its prepared home and Git retains its unattended
  defaults. Changing precedence would require reviewing those driver invariants.

- 2026-12-12 15:55 CET — Script environment after review. Considered passing the
  sandbox environment directly or sharing the existing agent filter. Chose the
  shared filter so Setup, Cleanup and cues inherit sandbox settings such as HOME
  and PATH while credentials and runner internals remain excluded. Project
  variables overlay those defaults. Reverting the shared filter would require
  restoring equivalent filtering for both callers.
- 2026-12-12 16:07 CET — Rebased after GitHub reported a conflict with the
  artifact runner change. Preserved both capability sets and gave the fake
  environment route the same path-prefix handling as the existing fake routes.
  Reverting that route change would break the artifact test's proxy-prefix
  fixture.
- 2026-12-12 16:24 CET — Environment startup retries after review. Considered
  gating the HTTP fetch on WebSocket connection or applying a bounded backoff to
  the HTTP attempts. Chose abortable retry waits so a short outage can recover
  while HTTP startup retains its independent deadlines. Removing the waits would
  restore immediate retry exhaustion on transport errors.
- 2026-12-12 16:46 CET — Cue start persistence after review. Considered
  reconnecting to request a resend or rejecting the cue explicitly. Chose
  rejection because the shell has not started and the user can retry after
  recovery without an unrelated reconnect. Switching to automatic resend would
  require coordinating it with the reloaded session's readiness.

### 2026-12-12 17:45 CET — PR #65 (project settings modal): worker decisions

1. **2026-12-12 10:20 CET — Where the open modal lives.** Context: a tab must be
   linkable and survive a reload, over the page behind. Options: a route per tab
   (`/projects/:id/settings/:tab`); search parameters on whatever page is open.
   Choice: `?settings=<projectId>&settingsTab=<tab>` read by a dialog host
   (`settings-url.ts`, `SettingsHost`). Reason: the page behind stays the user's
   page (the mockups draw the app behind), and no shared router file changes.
   Revert: replace the host with a shell route and drop the parameters.
2. **2026-12-12 10:20 CET — History.** Options: replace on every change; push on
   every change; push on open only. Choice: opening pushes an entry, switching
   tabs replaces it, closing goes back to the entry before (or drops the
   parameters when the page was loaded with them). Reason: Back closes the
   modal, and a tab switch does not fill the history. Revert: `SettingsHost`'s
   `close` and the open request's navigation.
3. **2026-12-12 10:25 CET — Entry points and a new extension point.** Context:
   the project row's menu is hard-coded in the projects feature; the mockups'
   gear is in the sidebar footer. Options: import the settings feature from
   `ProjectItem`; a contributed menu entry. Choice: the smallest extension
   point, `projectMenuItems` (`{ id, label, icon, onSelect(projectId) }`),
   rendered between "New task" and "Archive project"; the gear is a
   `sidebarFooter` entry that opens the current page's project (the project
   route, or the session's project) and is hidden on pages of no project.
   Reason: features stay independent (the README's rule). Revert: drop the
   extension point and the footer entry.
4. **2026-12-12 10:30 CET — Built from the overlay pieces, not `Modal`.**
   Context: `ui/Modal` puts the title above everything; the mockup puts it in
   the right column beside the navigation. Options: change the shared primitive;
   compose `ModalSurface`, `Portal`, `focus.ts`, `useDismiss`, `useFocusReturn`
   in the feature. Choice: compose, mirroring `Modal`'s behaviour (trap, Escape,
   focus back, body scroll lock). Revert: give `Modal` a layout slot and use it.
5. **2026-12-12 10:30 CET — Unsaved changes.** Options: confirm on close only;
   block every navigation that drops an editor. Choice: editors register pending
   edits (`useUnsavedChanges`); `useBlocker` asks "Discard unsaved changes?" for
   closing, another tab, Back, a link behind and (natively) a reload. Scripts
   keeps both phases' drafts while switching Setup/Cleanup. Escape inside an
   open editor cancels that editor only. Revert: remove the blocker; editors
   keep working without it.
6. **2026-12-12 10:35 CET — How each tab saves.** Following the mockups: General
   (pencils, toggle) and Agents (dropdowns) save each change at once,
   optimistically, rolling back on an error; Scripts saves with the footer's
   "Save changes"; Environment and Cues save per form. Revert: per tab.
7. **2026-12-12 10:40 CET — Compatibility with the original P5 draft.** Context:
   the stacking base accepted `settings` and `defaultBranchAuto` without writing
   them. Options: trust a 200; compare the answer with the change. Choice:
   compare (`changeApplied`), show the server's copy and "This server does not
   save this setting yet.". Reason: "degrade cleanly", and no false "saved".
   Revert: drop the check in `useProjectPatch`.
8. **2026-12-12 10:45 CET — Effort in the Agents tab.** Context: the brief asks
   for effort per role; the mockup shows only agent and model. Choice: a third
   dropdown in the Agent row ("High effort", "Default effort"), wrapping under
   the label on phones. The model dropdown says "Default model" for `null` and
   its "Default" entry names the default model. Revert: remove the third
   `Picker`.
9. **2026-12-12 10:45 CET — Agent problems.** Choice: the catalog check
   (`checkAgentSettings`) marks a stored agent the catalog refuses; the server's
   422 problems replace it until the next choice. Unavailable drivers are
   disabled with the reason. Revert: show only the server's problems.
10. **2026-12-12 10:50 CET — Keeping environment values out of everything.**
    Context: TanStack keeps a mutation's variables in its cache. Options:
    `useMutation` with the value as variables; a plain async call. Choice: a
    plain call from the form; the value leaves the form's state as soon as it is
    sent (the user retypes it after a refusal); the pasted text likewise. The
    value field is a multi-line textarea in clear while typing (PEM keys fit),
    never prefilled, with no reveal control. Revert: none intended.
11. **2026-12-12 10:50 CET — Every value masked.** Context: the mockup shows one
    value in clear and a "Secret" badge. Choice: P5 Decision 2 makes every value
    write-only, so every set value is masked, unset ones say "Not set", and each
    row shows when it was saved. Revert: with the protocol's revert of
    Decision 2.
12. **2026-12-12 10:55 CET — Running a cue from the settings.** Context: the
    mockup has a play button per cue, but running needs a session. Choice: the
    button opens a menu of the project's sessions that can receive it (not
    archived; provisioning, ready, running or waiting for permission), and sends
    the cue to the chosen one; every `CueApiError` code has its sentence.
    Revert: hide the play button.
13. **2026-12-12 11:00 CET — Sample settings in the shared project.** Context:
    the projects feature's fixtures own `GET /api/projects/:id`, and mock routes
    cannot be overridden per scenario. Options: override the route (duplicate
    route, order-dependent); give the shared `cctf-2` the mockups' settings.
    Choice: the shared sample; tests that need other settings use a stateful
    stand-in (`server.ts`) through `renderApp`'s `respond`. Superseded by
    Decision 25 after the shared fixture changed the default agent shown by
    Automations.
14. **2026-12-12 11:00 CET — Icons the SPEC list lacks.** The mockups draw a
    pencil, a bot (Agents) and, for reordering, a grip is needed. Options: add
    them to `ui/Icon`; local icons. Choice: `SettingsIcon` in the feature, same
    stroke rules. Reason: no shared file change while other web features run in
    parallel. Revert: move the three shapes into `ui/Icon`.
15. **2026-12-12 11:05 CET — Copy that names what the product does.** Scripts:
    "/bin/sh in the session's sandbox" (the runner runs `/bin/sh -c`), the
    protocol's path variable descriptions, the phase totals; Cues: "sandbox" not
    "terminal"; Environment: what the variables reach. Revert: the strings in
    the tabs.
16. **2026-12-12 11:10 CET — Phones.** No phone mockup exists. Choice: a
    full-screen page, the navigation first (no tab parameter), a back button on
    a tab, focus following between the two screens, 40–44px targets. Revert:
    drop the `mobile:` classes and the nav-first screen.

17. **2026-12-12 14:50 CET — Preserve Scripts and Cues text.** The final P5
    contract counts and stores the original command and Cue body. Use exact
    values in change detection, validation, and requests. Trimming before
    comparison or serialization would drop whitespace-only edits and could alter
    shell behavior. To revert, restore the former UI normalization alongside a
    protocol revision.
18. **2026-12-12 14:50 CET — Unsupported settings writes.** P5 now returns 400
    for settings writes until M1 arrives. Reuse the existing request error and
    rollback path for the server’s message, and keep the response check for
    older deployments. A separate capability probe would require an API
    contract. To remove the compatibility check once older servers are retired,
    remove `changeApplied` from the mutation.
19. **2026-12-12 14:51 CET — Rebased PR branch.** The previous stacked ref was
    already pushed. Open the PR from a new branch in the session namespace to
    avoid replacing that ref. To use the original branch name would require a
    coordinated ref update.

20. **2026-12-12 15:17 CET — Queue settings writes per project.** The review
    reproduced out-of-order renames and stale optimistic rollback. Options were
    to block all saves while any row saves or to queue saves by project through
    TanStack Query. Use mutation scope and keep optimistic writes and rollback
    inside the mutation function, where they run in order. Disable repeated
    edits for a pending agent role because every picker submits the full role.
    To switch to a project-wide block, replace the queue and per-role guard with
    a shared pending check at the submission points.

21. **2026-12-12 15:35 CET — Preserve Scripts drafts during a save.** The review
    showed that success discarded newer edits in the same phase. Clear only the
    submitted phase snapshots still present at success. To remove the snapshot
    check, disable step editing while the save is pending. That option
    interrupts editing during the request.
22. **2026-12-12 15:35 CET — Keep one form open per resource tab.** The review
    found that switching Cue and Environment row editors dropped a draft outside
    the URL guard. Disable competing row editors while any form is open, as the
    toolbar already does. To remove the disabled actions, add a confirmation
    before replacing a changed draft.
23. **2026-12-12 15:35 CET — Use the rejected Agent choices in 422 messages.**
    Keep returned problems with the attempted settings. Saving the previous role
    in the cache still restores the controls. To remove the captured choice,
    extend the error response with the values needed for each field message.
24. **2026-12-12 15:35 CET — Share the live sessions source with Cues.** The
    existing session hook shares the board stream and polls as a fallback, so an
    open picker sees new sessions. To replace the shared hook, keep polling
    enabled while Cues is open. The update would arrive on the next refresh.

25. **2026-12-12 16:00 CET — Make the populated settings project opt-in.** After
    #66 merged, its Automations test expected the shared project’s default Fake
    agent. M2’s global fixture had changed it to Claude Code. Options were to
    change the Automations test’s input or isolate the settings data at its
    source. Restore the shared defaults and let each scenario override the
    project in REST and streams. Replacing the explicit option would require
    another way for Settings to seed both protocols consistently.

26. **2026-12-12 16:12 CET — Keep queued Agent roles guarded across tab
    mounts.** Read pending mutations by project and role from the query client.
    Instance-local state forgot queued saves when the page remounted. An
    alternative is to keep the Agents tab mounted, which retains unrelated UI
    state too.
27. **2026-12-12 16:12 CET — Lock submitting forms.** Cue and Environment
    editors disable their inputs and consume Escape during submission. Leaving
    editing enabled would require separate identities for submitted data and a
    new draft.
28. **2026-12-12 16:12 CET — Record General on the desktop URL.** Specify the
    tab when opening on desktop and normalize an implicit General link with
    replace. This keeps the same editor through a viewport change. Keeping
    implicit tabs would require latching the active tab separately from the URL.
29. **2026-12-12 16:12 CET — Limit live Cue targets to the background project.**
    Match the active route before subscribing, poll other scopes, and skip
    loading without cues. A passive hub API would also share existing
    connections, at the cost of a new feature-wide subscription API.

30. **2026-12-12 16:42 CET — Share the sidebar’s project stream selection.**
    Reuse the Orchestrator-chat exclusion in Cues so a chat keeps its single
    session stream while targets come from the REST query. To replace the shared
    selection with a passive hub lookup, preserve the polling fallback and the
    single-connection limit.
31. **2026-12-12 16:42 CET — Keep cached lists and drafts on failed refreshes.**
    Render the refresh error and Retry alongside the cached Cue or Environment
    editor. Moving the drafts to the tab owner could preserve text too, but
    would still remove the active editor while a refresh fails.

### 2026-12-12 18:13 CET — PR #63 (live browser in the sandbox): worker decisions

Times are on 2026-12-12 in Europe/Paris. Inherited decisions and measurements
are from the previous worker's handover.

1. **09:30 — Image.** Use Debian's signed, pinned headless package instead
   of full desktop Chromium or another distributor. This supports both
   image architectures and retains Debian's update path. Revert by changing
   the package and executable pin together.
2. **09:35 — Process isolation.** Docker's default profile and capabilities
   prevented Chromium's sandbox from starting in the prior worker's probes.
   Additional capabilities or wider seccomp worked. Enable the flag in the
   image and document the resulting renderer access. Remove the flag when a
   compatible provider profile is available.
3. **09:42 — Headless dependency.** A lower-version placeholder satisfies
   the unused `x11-utils` dependency and preserves apt consistency. The
   alternative full dependency chain increased the image to 1.27 GB. Remove
   the placeholder stanza to install the full chain.
4. **09:50 — Browser lifetime.** Use loopback DevTools for requests and hold
   the debug pipe for parent death. A port alone left the browser running
   after a killed runner. Remove the pipe flag and its descriptors only if a
   different process lifetime mechanism replaces it.
5. **10:00 — Frame defaults.** Use 1280 × 800, quality 70, then progressively
   lower quality and scale for oversize pictures. A single fixed smaller
   viewport would reduce fidelity on every page. Adjust the frame ladder
   and viewport constants to retune.
6. **10:10 — Fake driver.** Keep the browsing flow opt-in through `browse`
   so regular fake turns preserve their event sequence. Remove the
   `browse` dispatch to restore only the original script.
7. **10:15 — Navigation reports.** Wait 150 ms for the first title update,
   then coalesce to one event per second. Match a user navigation by loader
   ID when Chromium supplies one. A back/forward with no history entry
   succeeds without moving the page. The initial empty tab stays outside
   the reported history. Change the reporting and history policy in
   `session-browser.ts` to revert.
8. **10:20 — Profiles.** Remove profiles on close and clear leftovers on
   runner startup after a crash. Retaining them would replay the previous
   Chromium state. Revert in `browser-manager.ts` and `launcher.ts`.
9. **10:25 — Transient CDP errors.** Retry screencast start while a viewer
   watches, and retry page state reads up to five times. Chromium sometimes
   rejects these during navigation. Change the retry constants to revert.
10. **10:35 — Relay.** Reuse the runner WebSocket and gate frames by its
    writer identity and stream ID. A separate connection would need
    independent authentication and instance routing. Use the same origin
    rule as mutating session routes. The relay can be removed at the
    gateway hooks.
11. **10:40 — Reconnection.** Keep existing viewers attached while their
    runner reconnects and send a fresh ready message when it accepts a
    replacement stream. A newly connected viewer without a runner gets
    `runner_unavailable`. Revert in the relay's readiness handlers.
12. **10:45 — Network.** Use the sandbox's network policy. A browser-only
    host filter would leave the agent shell with different reach. Document
    tested isolation and the unfiltered host and metadata paths. A provider
    network policy would change this boundary.
13. **10:55 — Availability.** Announce `browser` only with a Chromium binary
    available, and close idle browsers after ten minutes without a viewer.
    Change binary discovery or the idle setting to revert.
14. **11:57 — Stack.** The inherited K1 commits already started at the
    fetched #37 head, which predates merged #38. Merge the initial current
    main into the local #37 base and replay only K1. This preserves both
    verified ancestors and makes the final rebase a replay of K1 alone.
15. **12:00 — Shared tool socket.** Add a browser variant to #38's tool
    request schema and reuse its environment, client and server. This
    replaces the inherited browser-only socket and its implicit session
    fallback. Keep the existing browser executable and preserve the bounded
    screenshot response. Revert by restoring the original browser
    transport from the first inherited commit.
16. **12:01 — Frame acknowledgements.** Keep the saved patch's bounded
    backpressure behavior and discard pending frames when their tab or
    browser closes. An immediate acknowledgement can outrun the runner,
    and withholding several acknowledgements can stall Chromium. Revert the
    frame completion callback and its CDP use together.
17. **12:03 — Driver instructions.** Use the pinned Codex
    `developerInstructions` field and the ACP append capability. This avoids
    changing the user's repository or asking the agent to discover the
    executable. Revert the driver handshake fields and the runner's instruction
    wiring to restore the prior discovery behavior.
    [Pinned Codex thread-start schema](https://github.com/openai/codex/blob/rust-v0.176.0/codex-rs/app-server-protocol/schema/json/v2/ThreadStartParams.json)
18. **12:24 — Later protocol head.** #37 advanced to `7e1e9a73` while the
    UI gate ran. Its browser schema and message contract stayed the same.
    Keep the verified stack for the handoff and replay K1 on the merged
    protocol once authorized. Rebase the K1 range onto the new protocol
    head if the stack needs to move before that.
19. **12:53 — Rebase onto merged #37.** Replay only the K1 commits from
    `64eff568` onto main at `a7877a2`. Preserve the Git credential section
    from #47 and add the browser boundary alongside it. The final protocol
    has the same browser schema. Revert K1 as a unit without reverting #37
    or #47.
20. **13:06 — Preserve #50 on the shared socket.** Main advanced to `cd9973eb`
    while the first main-based UI gate waited for Docker. Git reported conflicts
    in the runner dispatch and tool schema. Stop the queued gate and replay K1
    on the new base. Keep separate request variants for review and browser
    commands, and exercise both on one socket. Reverting K1 leaves the reviewer
    dispatch and schema in place.
    [Reviewer runner change](https://github.com/Neptnium/orchestrator/pull/50)
21. **13:33 — Main advanced with #52.** The composer changes touch web files
    and a merge preview with main at `e2913be5` was clean. Keep the same
    K1 head under the UI gate. Rebase when a later main change conflicts.
    [Composer changes](https://github.com/Neptnium/orchestrator/pull/52)
22. **13:51 — Preserve #57 on the shared socket.** Main advanced to `fc93a631`
    with a conflicting tool client and schema. Preserve orchestrator capability
    and role checks, permission-progress timeouts, and disconnect handling. Keep
    the browser request and response size limit alongside them. Reverting K1
    leaves #57's command path in place.
    [Orchestrator runner commands](https://github.com/Neptnium/orchestrator/pull/57)
23. **13:53 — Chromium fixture startup in hosted CI.** The installed
    browser aborted during startup and all 12 affected tests failed. Use
    the existing `ORCH_TEST_BROWSER_NO_SANDBOX` switch for the hosted unit
    step, matching the Docker e2e's Chromium mode. This keeps the browser
    fixtures running and leaves the runtime configuration separate. Revert
    by removing the step environment variable.
24. **14:05 — Integrate the server and Browser panel merges.** Main advanced to
    `08d3dafb` and GitHub reported conflicts. Keep both controllers and both
    gateway request paths. Preserve the orchestrator and browser API scenarios
    and run the complete UI gate again because their script changed in the
    rebase. Remove the K1 relay and scenario to revert its portion of the
    resolution.
    [Server orchestrator changes](https://github.com/Neptnium/orchestrator/pull/58)

25. **14:40 — Recover browser state across runner restarts.** Keep one
    browser-open flag in the recovery summary and compaction checkpoint.
    When an attached session recovers, record `browser.closed` with
    reason `crashed` if its former Chromium was open. This follows the
    event log and works after compaction. Revert the checkpoint field and
    startup event together.
26. **14:40 — Redact before enforcing length limits.** Apply the existing
    runner redactor to complete navigation fields, as for frames. A
    credential crossing either length limit now gets replaced as a whole.
    The ordering is covered by a test with a token spanning each limit.
27. **14:40 — Deliver cleanup without waiting for a response.** Send a stop
    for the exact stream as soon as the last viewer leaves, including a
    start still awaiting an answer. Clean up a timed-out start carrying
    the same ID. This preserves the existing cap for requests awaiting
    responses. Revert the cleanup send and restore the old watch handling
    together.
28. **14:40 — Reuse screencast retry on quality changes.** Route the
    lower-quality restart through the regular cast function. Chromium can
    refuse the first attempt during a page swap, and the same retry now
    recovers. Revert the shared restart mode together with its caller.
29. **14:42 — Rebase over the security merges.** Preserve main's Docker
    peer authentication, credential exposure and redaction guidance, then
    update the Chromium notes to distinguish prior observations from the
    current settings. Rerun the API e2e for the browser lifecycle and
    network checks.
    [HTTP security changes](https://github.com/Neptnium/orchestrator/pull/59)
    [Sandbox hardening](https://github.com/Neptnium/orchestrator/pull/60)

30. **15:14 — Bound cold navigation.** Share the runner's 10 s budget
    across opening Chromium and issuing the navigation. A launch that
    finishes after the deadline can leave a blank browser ready for the
    next command. Extending the server wait would leave the command
    budget open beyond the protocol limit. Revert the shared deadline
    in the user navigation path.
31. **15:14 — Retry viewer starts during runner attachment.** Return the
    existing `runner_unavailable` error when an active browser manager
    is waiting for session attachment. The merged viewer already retries
    this code. Revert by restoring the single `browser_unavailable`
    response in the missing-session path.
32. **15:14 — Confirm the history entry.** Check Chromium's current
    history entry ID on the committing tab before reporting success for
    Back or Forward. History can contain a URL more than once, so a URL
    comparison would accept the wrong entry. Revert the entry check and
    its caller together.
33. **15:28 — Test the production navigation budget.** Use the runner's
    default 10 s deadline in the real Chromium suite. Its old 2.5 s test
    override was sized for a warm page and expired during startup. The
    fake suite keeps its short deadline for deterministic expiry tests.
    Restore the test timing override to revert this fixture change.

34. **15:45 — Preserve the webhook and browser security sections.** Main
    advanced to `49bb8d40` with an overlap in `ARCHITECTURE.md`. Rebase K1
    and keep both sections. The rebased browser runtime and e2e script
    match the preceding e2e run. Reverting K1 leaves the webhook guidance
    and implementation in place.
    [GitHub sync and webhook](https://github.com/Neptnium/orchestrator/pull/49)

35. **16:03 — Allow hosted Chromium to start in the real-browser fixture.**
    Hosted startup exceeded 10 s and left the next history test without
    its first entry. Give the real-browser fixture 30 s so it can check
    navigation and history under CI load. Keep the 10 s production
    deadline and the fake-CDP timeout regression. Revert by removing the
    fixture override.

36. **16:08 — Allow more time for cold navigation within the RPC.** Give
    the browser startup and user command a shared 14 s ceiling, one second
    below the server deadline. A page can use at most 10 s of that budget.
    Extending the server timeout would change the protocol, while keeping
    the warm limit for startup affected a working browser under CI load.
    Revert the separate cold setting to restore the previous shared 10 s.
37. **16:08 — Use one deadline for Back and Forward.** Start it before
    the history query and pass the remaining time through the command
    and confirmation. Send a timeout stop at the deadline without waiting
    for its acknowledgement. Revert the runner history timeout and
    restore the original independent CDP timeouts to reverse the change.
38. **16:08 — Match Reload by Chromium's loader ID.** Observe the main frame's
    reload start and require that loader to commit. A fragment change or another
    document with the same URL can otherwise count as success. Revert both the
    event handler and the loader check together.
    [Chromium Page protocol](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Page.pdl)
39. **16:11 — Preserve #68 on the shared socket.** Rebase onto
    `29fcbaf1` and keep the artifact and browser runner initialization,
    request variants and dispatch. Reverting K1 leaves the artifact
    command and automation prompt handling in place.
    [Artifact runner changes](https://github.com/Neptnium/orchestrator/pull/68)

40. **16:36 — Preserve gateway ingress budgeting and browser relay.**
    Rebase onto `d19cc512`. The gateway still queues and budgets text
    messages and retires ended runners. Valid browser frames relay
    immediately to viewers whose send buffers have space. Queueing
    browser frames would add latency and another buffer. Reverting the
    browser branch leaves the text budget and runner retirement in
    place.
    [Runner gateway hardening](https://github.com/Neptnium/orchestrator/pull/64)

41. **17:08 — Keep the bounded SSE and browser viewer documentation.** Main
    advanced to `7f6ed617` and GitHub reported a conflict in the server README.
    Preserve #62's updated SSE section and the browser viewer section. The
    runner, browser relay, sandbox image and e2e files match the API-gated head.
    Run the plain gate after the rebase. Reverting K1 leaves the bounded replay
    text and implementation in place.
    [Session history and ingestion limits](https://github.com/Neptnium/orchestrator/pull/62)

42. **17:28 — Account for the launcher deadline in the hosted fixture.**
    CI exceeded the fixture's inherited 20 s wait for the DevTools
    endpoint. Raising the command budget alone cannot give the process
    more time to start. Give the fixture launcher 45 s and its cold
    command 55 s, within the fake server's 60 s wait. Production values
    remain 20 s for the launcher, 14 s for a cold user command and 10 s
    for a warm command. Revert both fixture values together.

43. **17:42 — Combine project scripts with browser lifecycle hooks.**
    Rebase onto `99903b76`, preserving the project environment and
    setup and cleanup scripts alongside the browser instructions,
    shared socket and shutdown hook. Keep the runner's shared tool
    environment precedence. Run the full API gate because the
    combined lifecycle participates in session attach and stop.
    Reverting K1 leaves the project script and environment paths
    in place.
    [Runner project scripts](https://github.com/Neptnium/orchestrator/pull/71)

### 2026-12-12 18:26 CET — PR #77 (no git auto-maintenance from runner commands): worker decisions

- **2026-12-12 17:45 CET: where to turn off auto-maintenance.** Context: the
  runner's own fetches leave a detached `git maintenance` running in the clone.
  Options: (a) `maintenance.auto=false` in `RUNNER_GIT_CONFIG`, for every runner
  git command; (b) `--no-auto-maintenance` on the review checkout's fetches
  only; (c) `maintenance.autoDetach=false`, so maintenance runs in the
  foreground; (d) retry a fetch that fails with this message. Choice: (a).
  Reason: the same overlap can hit any runner git command that follows a runner
  fetch (worker branch fetches, push detection), and one setting covers today's
  and future call sites. (b) needs every fetch call site to remember it. (c)
  makes fetches wait for repacks in short-lived sandbox clones. (d) papers over
  the race. Revert: remove the `['maintenance.auto', 'false']` entry.
- **2026-12-12 17:45 CET: how to show the cause deterministically.** Context:
  the runner-level reproduction depends on load. Options: a timing reproduction
  in the test (flaky by nature), or observing the cause directly. Choice: the
  new test observes, through git's trace2 output, that the checkout starts no
  maintenance process. That holds on every run, whatever the load. Revert:
  delete `review-checkout.test.ts`.
- **2026-12-12 17:45 CET: scope.** The ineffective `--deepen` (follow-up 1) is a
  separate change to the checkout's fetch strategy, so it is left out of this
  PR.

### 2026-12-12 18:27 CET — PR #75 (model catalogs per owner): worker decisions

- 2026-12-12 16:58 CET. The legacy catalog has no source session or ingestion
  time. We considered dropping all rows or attributing each row using retained
  events. The migration keeps a row only when the full catalog and driver match
  a retained report from exactly one owner. It drops unmatched and ambiguous
  rows, so those users fall back to the static list until the next report. The
  down migration restores the legacy table shape empty to avoid exposing private
  catalogs through the old global reader.
- 2026-12-12 16:58 CET. The same table provides model labels to the built-in
  review projection. We considered changing the composer route alone or applying
  the owner filter to both readers. Both readers now scope the lookup to the
  relevant owner so the review summary cannot disclose another account's labels.
  Reverting the fix takes a server and schema rollback together.

### 2026-12-12 18:36 CET — PR #78 (deterministic pull request rate-limit test): worker decisions

- 2026-12-12 18:06 CET. Considered changing product backoff, coordinating the
  dispatcher, and changing the simulated expiry. Chose SQL `now()` in the
  fixture because the dispatcher uses Postgres to decide what is due and the
  skew reproduction fails at recovery. The rate-limit duration and persisted
  deadline checks still exercise the product computation. Revert this commit to
  restore the previous fixture.
- 2026-12-12 18:06 CET. Considered keeping the PR-only request count and
  rewriting `next_sync_at` before the pre-reset passes. Chose to check all
  endpoints against the same count and use the persisted schedule directly so
  the test observes the unmodified backoff across restart. Revert the
  request-count and pre-reset setup hunks to restore the previous assertions.
