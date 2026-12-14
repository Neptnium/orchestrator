# Decisions: Unattended run, part 7

[Decision log index](../../DECISIONS.md)

### 2026-12-12 21:42 CET — PR #80 (caps on what a sandbox makes the server store, SEC-09): worker decisions

- **2026-12-12 18:05 CET, revised 18:55 CET. A future `ts` fails the session
  (history-budget path); not clamped, not just refused.**
  - Context: the brief allows refusing or clamping "as the protocol allows".
  - Options: (a) clamp to the server's time; (b) clamp to now + skew; (c) refuse
    the batch with a connection-level `protocol_error`, storing nothing; (d)
    fail the session as the history budget does.
  - First choice: (c). The orchestrator's review pointed out that the runner
    resends a refused batch at every reconnection (its backoff resets at
    `welcome`, about every 0.25–0.5 s), which wedges the session. Revised
    choice: (d).
  - Reason: (d) is what the protocol already documents for a batch the server
    will not take (`error protocol_error` + `session.closed`, socket kept for
    other sessions). The runner drops the session and its buffer, and the
    session ends `failed` with the reason recorded. (a) and (b) contradict "`ts`
    is stored as `created_at`" and resend rule 2: an identical resend of a
    clamped event would be a `seq_conflict`.
  - Cost: a runner whose clock really is more than 5 minutes ahead loses the
    session. In Compose the sandboxes share the host kernel clock with the
    server, so that only happens to a sandbox writing its own `ts`.
  - Revert: drop the `Date.parse(event.ts) > latest` branch in
    `ingestRunnerEvents`, the `clock_skew` reason and the setting.
- **2026-12-12 18:10 CET. `ORCH_RUNNER_CLOCK_SKEW_SECONDS` default 300, minimum
  1, checked only on new events (seq above the stored one).** 5 minutes covers a
  development server running outside Docker Desktop's VM. Duplicates are skipped
  before the check, as in the history-budget path. Revert: change the default.
- **2026-12-12 18:15 CET. A repair migration with a fixed 5-minute allowance.**
  Without it, a reading planted in 2099 before this fix stays pinned forever.
  Migrations have no configuration, so they use the default allowance. Usage
  rows are deleted (the next reading recreates them), and `last_activity_at`
  becomes `now()`. Revert: drop the corresponding statements in the migration
  before it is applied anywhere.
- **2026-12-12 18:35 CET. The usage cap keeps the newest N by
  `(reported_at, seq, session_id)`, default 10, trimmed in the ingest
  transaction.**
  - Options: refuse new labels beyond N (a sandbox could then lock a new honest
    account out for good) or keep the newest (the brief's wording).
  - Choice: keep the newest. Existing rows over the limit are trimmed lazily at
    the next reading, with no migration, because the limit is a setting.
  - Revert: remove the `delete` in `projectUsageReports`.
- **2026-12-12 19:00 CET. One unread `needs_input` per session by not raising,
  rather than by updating the row.**
  - Options: (a) move the unread row's key to the newest request; (b) leave the
    row as it is and add nothing.
  - Choice: (b). With (a), an `approval_mode` resolution of the newest request
    would delete the row while an earlier request still waits. (b) also writes
    no receipt, so the same request re-sent after the row was read raises again.
  - The orchestrator lookup falls back to the unread row.
  - Revert: remove the `unread` check in `NotificationsService.insert` and the
    fallback in `needsInputNotificationId`.
- **2026-12-12 19:35 CET. Overlapping permission requests keep the session alert
  (review of #80).**
  - Options: (a) move the alert's key to a remaining open request; (b) leave the
    alert as it is while the session still needs input.
  - Choice: (b), using the projection F19 already computes for the resolved
    event (activity `needs_input` while another request is open). It needs no
    query or key bookkeeping, and the orchestrator lookup already falls back to
    the unread alert.
  - Cost: if the alert's own request was answered automatically, then the last
    one also automatically, the alert ends read instead of deleted.
  - Revert: drop the `projection.activity === 'needs_input'` early return and
    the `clearSessionPermissions` fallback in `projectSessionEvent`.
- **2026-12-12 20:40 CET. Alert coverage from a stored anchor and the batch's
  open requests (review round 3).**
  - Options: (a) an expression index on the request identity in
    `session_events`; (b) store the anchor on the alert and reuse the open
    requests ingest already folds.
  - Choice: (b). It adds no index on the append-only log, reads no history under
    the session lock, and keeps the protocol's `trackSessionPermissions` (which
    I may not edit) as the source of truth. The map of seqs only follows it.
  - Revert: drop `request_seq` and the `open` map, and go back to the round-2
    query.
- **2026-12-12 20:05 CET. The unread alert stands for the requests made since
  the one that raised it (review round 2).**
  - Options: (a) track which requests each alert covers in a column; (b) derive
    it from the log.
  - Choice: (b). A request at or after the alert's raising request, still
    unanswered at the resolution, keeps it unread. It costs one query, only on a
    resolution that leaves the session needing input.
  - Revert: return to the round-1 rule (keep while the activity is
    `needs_input`) by dropping `alertCoversOpenRequest`.
- **2026-12-12 19:45 CET. `ci_failed` receipts stay out of the session cascade
  (review of #80).** Pull request sync can find the same pull request from
  another session on its branch and dedupes by repository, PR and head;
  cascading the receipt would re-send an alert for an unchanged head. Those
  receipts are bounded by real CI runs, not by what a sandbox sends, so leaving
  them unbounded is outside SEC-09. Revert: set `session_id` for every type in
  `insert` and drop the `<> 'ci_failed'` filter from the backfill.
- **2026-12-12 19:45 CET. Notifications prune subscriptions above the cap before
  pushing (review of #80).** Pruning happens at the moment the count matters
  (one job per row), under the user lock that registration also takes, with the
  registration ordering. Pruning in the migration alone would not cover a
  lowered setting. Revert: remove the `prunePushSubscriptions` call in
  `NotificationsService.insert`.
- **2026-12-12 19:00 CET. Receipts are deleted with their session
  (`on delete cascade` on a new `session_id` column), not with the pruning.**
  The pruning keeps 500 visible rows, and receipts exist precisely so that a
  cleared or pruned notification does not come back. Once the session is gone,
  `raise` returns null anyway, so its receipts serve nothing. Older receipts
  whose session cannot be known stay. Revert: drop the column; the migration's
  `down` does it.
- **2026-12-12 19:00 CET. Push subscriptions: drop the oldest beyond 10 rather
  than refuse.** The protocol documents only 201 (and 409 for another user's
  endpoint); dropping keeps that contract. A browser that registers again keeps
  its row and its `createdAt`. The order is by registration (`created_at`, then
  id), and the subscription just registered is always kept. Revert: remove the
  `delete` in `PushService.subscribe`.

### 2026-12-12 22:35 CET — PR #84 (review merge base found by deepening, QW2): worker decisions

- **2026-12-12 21:45 CET: how to make the default branch part of the request.**
  Context: an up-to-date remote-tracking refspec is not asked for, and a git ≥
  2.54 server deepens only what is asked for. Options: (a) add
  `refs/heads/<default>` without a destination next to the tracking refspec; (b)
  ask for main's commit by id (the local `origin/<default>`), which stops
  following the remote's main; (c) `git ls-remote` first, then ask by id, which
  adds a network round trip per step; (d) `--shallow-exclude=<default>`, which
  leaves the merge base itself out of the clone. Choice: (a). Reason: one extra
  refspec, no extra round trip, and `origin/<default>` keeps following the
  remote. Packet traces show a `want` for main's tip with it, from git 2.39.5
  and 2.54 clients. Revert: drop `branch` from `refspecs` in
  `deepenToMergeBase`.
- **2026-12-12 21:45 CET: keep `--deepen` instead of an absolute, growing
  `--depth`.** Context: the two server generations compute `--deepen`
  differently. Options: keep `--deepen`; switch to `--depth=100, 150, …`
  (absolute from each want, the same on every server version). Choice: keep
  `--deepen`. Reason: once both sides are asked for, it converges under both
  semantics (checked with git 2.39.5 and 2.54 on both ends). It also keeps the
  existing step constants. An absolute depth needs main asked for just the same,
  and it cuts a deeper history the clone already has at every step. Revert: not
  applicable (no change made).
- **2026-12-12 21:50 CET: where the test lives.** Context: the brief asks for a
  long pull request whose merge base is deeper than the first fetch, and proof
  that deepening found it. Options: the runner-level `test/reviews.test.ts`
  (HTTPS git host), or the unit test of `checkoutReviewCommit` (`file://`
  origin). Choice: the unit test. Reason: it can see every git process the
  checkout starts (trace2), it is deterministic and fast, and its fixture can
  put history below the merge base. Only then does "the clone is still shallow"
  prove `--unshallow` was not needed. The existing runner-level long pull
  request test has the root commit as its merge base, so its clone ends complete
  either way; it is unchanged and still passes. Revert: delete the new test.
- **2026-12-12 21:50 CET: scope.** The first fetch
  (`--depth=50 origin <commit>`) is unchanged; see the follow-ups.

### 2026-12-12 23:07 CET — PR #83 (stable ci_failed key and firing receipt pruning, QW3): worker decisions

- **2026-12-12 21:55 CET: what makes the `ci_failed` key stable.**
  - Context: the brief suggested "the pull request's own id or its stored URL as
    first recorded". Neither was stored. Every call requests an installation
    token by repository name. `GitHubInstallationTokens.issue` refuses a token
    whose repository name differs from the one requested, and GitHub may refuse
    the former name outright. Either way, a row that still holds the old name
    cannot read anything after a rename, so the single-session `storeLink` path
    never gets to notify a second time. The duplicate that can happen is across
    sessions. A head notified under the old name is read again, after the
    rename, by a session whose row was created or checked under the new name.
  - Options:
    - (a) A new column holding each row's first-recorded URL (migration). This
      does not fix the cross-session case, because each session records its own
      URL.
    - (b) GitHub's repository id. Needs a column and an extra repository read on
      the link path.
    - (c) GitHub's pull request `id`. Already in every pull request answer the
      sync reads, so no migration and no extra call.
  - Choice: (c).
  - Reason: exact across sessions, renames and transfers, at the smallest
    change.
  - Revert: restore
    `pullRequestNotificationKey(host, read.repository, number, head)` in
    `PullRequestSyncService.storeFound` and drop `PullRequest.id`.
- **2026-12-12 21:55 CET: receipts stored by servers before this change.**
  - Context: changing the key orphans existing `ci_failed` receipts (#74 merged
    at 18:52 CET today). After an upgrade, a head that is still failing would be
    notified again.
  - Options: accept one duplicate per failing head at upgrade; migrate the
    receipts (impossible, because the pull request id was never stored); or
    treat a receipt under the former key as a match.
  - Choice: `formerDedupeKeys`, one indexed primary-key lookup per raise.
  - Reason: dedupe across a restart onto the new version. The former key only
    ever suppresses a notification, never adds one.
  - Revert: drop `formerDedupeKeys` from the sync call. The option can be
    removed once no deployment holds pre-upgrade receipts for open failing
    heads.
- **2026-12-12 22:29 CET: legacy match must still record the stable receipt
  (review round 1).**
  - Context: a legacy `ci_failed` receipt suppressed the notification without
    writing the stable receipt. After a later rename, another session built the
    legacy key under the new name, found neither receipt and notified again.
  - Options: upsert the stable receipt inside the legacy branch; or insert the
    stable receipt first and then check the legacy keys.
  - Choice: insert first, then check, in the same transaction.
  - Reason: one code path, and the stable receipt is always written.
  - Revert: move the former-key check back before the receipt insert
    (reintroduces the bug).
- **2026-12-12 22:00 CET: firing receipt horizon.**
  - Context: a receipt is read only by `reserve`'s
    `insert … on conflict do nothing`, to reject a second delivery of the same
    UTC minute. Admission (overlap, cooldown) reads
    `automations.last_admitted_*` and `automation_runs`, never a receipt.
    pg-boss 12.41 (`node_modules/pg-boss/dist/plans.js`) keeps a queued job
    until `keep_until = start_after + retention_seconds`. That is 14 days by
    default, and `JobsService` does not override it. A retry moves `keep_until`
    by its backoff (2 to 32 s, five retries, 30 s expiry each), so a few minutes
    at most.
  - Options: 14 days plus a small margin; 30 days; read the queue's retention at
    run time.
  - Choice: a constant 30 days, more than twice the retention.
  - Reason: simple and generous, and the Postgres test fails if the
    `automation.run` queue's real `retention_seconds` ever exceeds half the
    horizon.
  - Revert: change `AUTOMATION_FIRING_RETENTION_DAYS`.
- **2026-12-12 22:00 CET: where the pruning runs and its bound.**
  - Options: prune inside `reserve`, per automation (a disabled automation would
    never be pruned); piggyback on `notifications.retain`; or a dedicated
    scheduled job, like `attachments.retain`.
  - Choice: a dedicated hourly `automations.retain` job registered by
    `AutomationRunsService.start`. It deletes at most 10,000 rows per run, in
    batches of 1,000. No index on `scheduled_for`, so no migration: the table
    holds at most about 2,880 rows per automation once pruned, and each run is
    one sequential scan.
  - Revert: remove the queue, the schedule and the worker. pg-boss keeps the
    schedule row until `unschedule('automations.retain')`.

### 2026-12-12 23:37 CET — PR #82 (F19 follow-ups, QW1): worker decisions

- **2026-12-12 21:40 CET, where the pending stop lives.** `SessionDetail` has no
  pending-stop field, and the brief forbids protocol changes. Options: a
  module-level store, a flag in the query cache, or the mutation cache read with
  `useMutationState`. I chose the mutation cache, the same pattern as
  `usePendingArchives`. It is scoped to the `QueryClient`, so tests are
  isolated. The mutation uses `gcTime: Infinity`. Cleanup scripts run before
  `session.detached` and can hold the detach past the default 5 minutes, and the
  Info panel that sent the stop can unmount meanwhile. A settled stop is
  harmless once the status has moved on, because a session never goes back to a
  live status. To revert, remove `mutationKey`, `gcTime` and `useStopRequested`,
  and pass `status` straight through again.
- **2026-12-12 21:45 CET, when the pending state ends.** The brief says "until
  the session's status changes". I chose "until the status is `stopping` or
  terminal" instead of "any change". A detach aborts the running turn, which
  moves `running` to `ready` before `session.detached`. Clearing on that change
  would re-enable the composer while the server still answers 409. To revert,
  compare with the status at click time in `useStopRequested`.
- **2026-12-12 21:50 CET, how the composer and task strip follow it.** Both
  render only in `SessionPage`, so the page computes one controls status and
  passes it to them. The components do not call the hook themselves. The task
  strip keeps its existing `stopping` behaviour and hides the per-task Stop
  buttons instead of showing them disabled. To revert, pass `status` again in
  `SessionPage`.
- **2026-12-12 21:52 CET, Stop's busy state.** I followed the repository pattern
  (`ConfirmDialog`'s pending label): disabled, label `Stopping…`, `aria-busy`. I
  applied it to a `stopping` status too, which before showed `Stop` disabled
  with a `Stopping…` description. The UI smoke test finds the button by its
  accessible name `Stop session`, which comes from the row label and does not
  change. To revert, restore the `Stop` label and the `Stopping…` description.
- **2026-12-12 21:20 CET, banner wording.** Lower-case and plain, in the style
  of the other reasons ("the sandbox could not be created"). The detail line
  already carries the agent's error, so the title only gives the cause. To
  revert, delete the entry; the banner then shows the raw code again.
- **2026-12-12 23:10 CET, the stop request chooses the reason text (orchestrator
  decision after round 2).** The run is finalized only on a definitive state, as
  on `main`. The pending-detach intent only chooses the failure text in
  `failureReason`: `REVIEWER_STOPPED_REASON` when a stop was requested,
  "unavailable" otherwise, for example for a deleted reviewer. The constant is
  exported from `review-projection.ts`, so recovery and the projection say the
  same thing. To revert, return "unavailable" unconditionally.
- **2026-12-12 22:59 CET, review round 2: no finalization before the runner is
  fenced (supersedes the two server entries below).** The reviewer showed that
  at the detach deadline a failed `provider.stop` leaves the sandbox `stopping`
  and retries. The runner can still deliver a buffered `review.submitted` then,
  so failing at the deadline also lost it. Options: find another earlier point,
  or finalize only when ingestion has drained (`session.detached`) or been
  fenced (the forced-stop events, written only after `provider.stop` and
  `remove` succeed). Before either, the server cannot know whether the runner
  holds a submission. `main` already ends the run on both, so I restored the
  base `review-reconciler.ts`, `commands.service.ts` and `sandboxes.service.ts`,
  and kept the tests. The brief's item 3 is therefore not implemented as a
  behaviour change. Its premise (a pending detach should fail the run sooner)
  trades a few seconds for lost reviews, which F19's reviewer had already called
  "a delay, not a wrong outcome". To revert, re-apply `bd9b8eec`; the
  retry-window tests then fail.
- **2026-12-12 22:25 CET, review round 1: wait for the drain (superseded).** The
  reviewer showed that failing the run as soon as a detach was requested can
  lose a `review.submitted` the runner recorded before the stop but delivered
  late; the projection only updates active runs. Options: revert to failing only
  after `session.detached`, or wait until the detach deadline. I chose the
  deadline. Before it, the existing drain delivers any earlier submission; after
  it, cleanup itself gives up on the runner's events (`forced_stop`). So the
  reconciler no longer depends on the cleanup job to end the run. The deadline
  formula moved from `waitForDetach` into `CommandsService.detachDeadline` so
  that both use one rule. To revert, drop `missedDetach` and the scan's `EXISTS`
  clause.
- **2026-12-12 21:05 CET, the reconciler scan (superseded).** Changing
  `failureReason` alone has no effect for a reviewer that still projects
  `running`: the scan only schedules `recover` for non-live reviewers. I added a
  detach `EXISTS` to the scan's active-run branch. Failing the run early is
  consistent with the runner: `detach()` aborts the running turn, so the
  reviewer cannot finish its review after the request. To revert, remove the
  `EXISTS` clause and the `findDetach` check.

### 2026-12-13 00:06 CET — PR #86 (runner token scopes and sandbox generations, S8): worker decisions

- **2026-12-12 21:55 CET — where scopes and generation live.**
  - Context: the brief asks to store them server-side with the token hash.
  - Options: columns on `sandboxes` (one token, overwritten on each
    provisioning); a `runner_tokens` table.
  - Choice: the table, keeping the tokens of earlier generations until the
    sandbox is deleted.
  - Reason: a superseded token is then told apart from an unknown one
    (`token_superseded` instead of `unauthorized`), and a sandbox can hold
    several tokens later (one per scope).
  - Revert: run migration `down`, which puts the latest token back on
    `sandboxes.runner_token_hash`.
- **2026-12-12 21:58 CET — the scope of the environment, attachment and artifact
  routes.**
  - Context: the brief lists three scopes, and these routes serve a session's
    own data to its runner.
  - Options: new scopes per route; `events`.
  - Choice: `events`.
  - Reason: the scope list stays as specified, and these routes are part of
    running the session the WebSocket carries. A `git`-only or
    `agent_credential`-only token cannot read them.
  - Revert: add a scope name in `RUNNER_TOKEN_SCOPES` and change the route's
    `authorizeRunner(…, scope)`.
- **2026-12-12 22:00 CET — when the generation moves.**
  - Context: "stopping, deleting or replacing".
  - Choice: on each successful provisioning and in the same update that ends the
    sandbox (stopped, crashed, failed). Deletion deletes the row and its tokens.
  - Rejected: moving it on the stop request, because the runner must still send
    `session.detached` and acknowledge the detach.
  - Crash and failure count as an end, like SEC-15.
  - Revert: remove `nextGeneration()` from those updates.
- **2026-12-12 22:02 CET — refusal codes.**
  - Choice: two new codes shared by every runner route and the WebSocket,
    `token_superseded` (401) and `insufficient_scope` (403), prepended to each
    route's codes. The upgrade answers with a `RunnerAuthError` JSON body
    instead of an empty 401.
  - Compatibility: older runners treat an unknown code as a plain refusal.
  - Revert: map both to `unauthorized` in `authorizeRunner`.
- **2026-12-12 22:03 CET — check order.**
  - Choice: token → generation → sandbox status → peer address → scope.
  - Reason: the generation comes before the address because an earlier
    generation's container is gone, so the address check would hide the reason.
    The scope comes last, after the caller is identified.
  - Revert: reorder `authorizeRunner`.
- **2026-12-12 22:05 CET — "immediately" on an open connection.**
  - Options: the bus signal plus the 15 s liveness pass only (per instance, not
    immediate across instances); a read per frame.
  - Choice: one primary-key read per text frame, plus the check under the lock
    in event and ack writes.
  - Binary browser frames are relayed without a read; they stop when the
    connection is closed.
  - Revert: remove the check at the top of `handleMessage`.
- **2026-12-12 22:10 CET — lock modes.**
  - First version: `FOR SHARE` in the writers. It made liveness updates queue
    behind a stalled ingest and exhausted the pool (SEC-02 test).
  - Choice: writers take `FOR KEY SHARE`; the transactions that can end a
    sandbox take `FOR UPDATE` as their first lock. Provisioning and
    failed-sandbox cleanup keep `FOR NO KEY UPDATE`: no token holds while a
    sandbox is provisioning, and prompts stored meanwhile must not wait for
    Docker.
  - Revert: `lock()` strength and `checkRunnerGrant`.
  - **Superseded at 22:45 CET**, after review: `FOR UPDATE` on the sandbox
    conflicts with the `FOR KEY SHARE` that every `runner_commands` insert takes
    through its foreign key. A transaction that locked a session and then stored
    a command (a command cue, and possibly others among the 18 `enqueue`
    callers) deadlocked with a crash being recorded on that session.
  - Options considered: take `FOR KEY SHARE` on the sandbox before the session
    in each such caller (the reviewer's suggestion); or move the fence to rows
    nothing else locks.
  - Choice: the `runner_tokens` rows. Writers and sends lock their token rows
    `FOR SHARE`; the transactions that end or delete a sandbox lock them
    `FOR UPDATE` right after the sandbox row, which is back to
    `FOR NO KEY UPDATE`, and before any session.
  - Reason: it fixes every caller at once and leaves the sandbox row's locks as
    they were on `main`.
  - Revert: `checkRunnerGrant`, `lockRunnerTokens`,
    `SandboxesService.lockForEnd`.
- **2026-12-12 22:12 CET — no command to a superseded connection.** Command
  delivery checks the grant before reading the outbox, because commands carry
  prompts. Revert: remove the check in `deliverCommands`.
- **2026-12-12 22:45 CET — fenced sends (review thread 2).**
  - Context: a delivery could read the outbox, then another instance end the
    sandbox, then this one send.
  - Choice: each command is sent inside a short transaction that holds its token
    rows `FOR SHARE` from the check through the synchronous send (`sendFenced`).
    The review prompt path takes the same lock inside `dispatchPrompt`, before
    its session lock.
  - Rejected: one transaction around the whole delivery loop, which would hold a
    pool connection across the loop's other queries.
  - Revert: send directly in `deliverCommands` and pass `sandboxId` to
    `dispatchPrompt`.
- **2026-12-12 23:15 CET — a submission locks its worker before its token
  (review round 2).**
  - Context: a `review.submitted` batch waited for the worker's session row
    (another sandbox) while holding the reviewer's token lock. A forced stop of
    the reviewer then waited for a busy worker.
  - Choice, as the reviewer suggested: `lockSubmissionWorker` first, then the
    token lock and the grant check, then any write.
  - Revert: move the grant check back above `lockSubmissionWorker` in
    `ingestRunnerEvents`.
- **2026-12-12 23:40 CET — an ingest locks only a session of its own sandbox
  (review round 3).**
  - Context: the session lock filtered by id alone, so a runner naming another
    sandbox's session waited on that row while holding its token lock.
  - Choice, as suggested: filter on `id` and the sender's `sandbox_id` before
    `FOR UPDATE`.
  - Revert: drop the `sandboxId` argument of `lockSession` in
    `ingestRunnerEvents`.
- **2026-12-12 22:14 CET — the generation stays server-side.** Not added to
  `SandboxSummary`, since the UI has no use for it. Revert: add an optional
  field with a schema default.
- **2026-12-12 22:15 CET — the remaining F10 left as a follow-up.**
  - Options: also add a per-connection writer epoch in Postgres.
  - Choice: not in this PR (one task, one scope). The known-limitations line now
    says exactly what remains.

### 2026-12-13 00:51 CET — PR #85 (agent credential delivered to the agent only, S9): worker decisions

1. **2026-12-12 22:09 CET. Shape of the answer.** Context: the route must allow
   a later model gateway without driver changes. Options: a typed credential
   (`{ kind: 'claude_oauth_token', token }`), or environment variables. Choice:
   a list of variables whose names are limited to `AGENT_CREDENTIAL_ENV_NAMES`
   (a subset of `SECRET_ENV_NAMES`). Reason: drivers just apply what they
   receive, so a gateway (for example `ANTHROPIC_BASE_URL` plus a short-lived
   `ANTHROPIC_AUTH_TOKEN`) only changes the server's provider and adds a name to
   the protocol list; the allowlist keeps the server from setting
   `PATH`/`LD_PRELOAD`-like variables, and every allowed name is already
   stripped from other children and reserved for projects. Revert: change the
   response schema and the two drivers' spawn lines.
2. **2026-12-12 22:09 CET. Who asks.** Options: each driver fetches, or
   `SessionRuntime.startAgent` fetches for every driver. Choice: the runtime,
   for every driver, just before building the driver. Reason: drivers stay
   unaware of the route; the server decides who needs what (empty answer for
   codex and fake); one extra request per agent start. Revert: skip the fetch
   when the session's driver is not `claude-code`.
3. **2026-12-12 22:09 CET. Missing credential.** Options: 503 (looks
   retryable), 409. Choice: `not_configured` 409, not retried; the runner
   reports `agent_credential_missing` with the server's message, other refusals
   `agent_credential_unavailable`. Reason: same status as the refused session
   creation without the token; a clear, distinct reason in the failed session.
   Revert: map codes differently in `fetchAgentCredential`.
4. **2026-12-12 22:09 CET. Retries and deadline.** 10 s per attempt, 3 attempts
   (1 s, 2 s apart), only `internal` or code-less answers retried, all within
   the existing agent startup deadline; reaching the deadline is
   `agent_credential_unavailable`. Reason: never a hang, no new setting. Revert:
   constants in `agent-credential.ts`.
5. **2026-12-12 22:09 CET. Server older than the route.** Options: fail the
   session, or start the agent without credential. Choice: Nest's default 404
   means "no credential", like the environment route. Reason: fake and codex
   sessions keep working on version skew; a claude-code session then fails at
   Claude Code's own authentication. Revert: remove the `isMissingRoute` branch.
6. **2026-12-12 22:09 CET. Token in the runner's own environment.** The Claude
   driver no longer keeps `CLAUDE_CODE_OAUTH_TOKEN` from the runner's
   environment (a sandbox created by an older server still has one): only the
   server's answer counts. Codex keeps its existing
   `OPENAI_API_KEY`/`CODEX_API_KEY` passthrough (unchanged, out of scope).
   Revert: restore the `keep` argument.
7. **2026-12-12 22:09 CET. Value length.** At least `MIN_SECRET_LENGTH` (8)
   characters, so every served value can be redacted; the server checks its own
   answer and refuses with `internal` otherwise. Revert: drop the `min` in the
   schema.
8. **2026-12-12 22:09 CET. Spawn-environment test.** A fake `claude-agent-acp`
   on `PATH` cannot run: `test/setup.ts` (F24) turns every agent CLI spawn into
   a missing path. I kept that guard and record the environment given to
   `AgentProcess` through a module mock in a separate test file instead. Revert:
   delete `agent-spawn-env.test.ts`.
9. **2026-12-12 22:09 CET. e2e.** The e2e server now has a generated dummy token
   and uses the default image as agents image, so claude-code is "available" in
   the e2e stack; no agent CLI exists in that image, so nothing real ever runs.
   Reason: the only way to run a real `docker inspect` on a claude-code sandbox
   and exercise the route over the real sandbox network. Revert: drop step 10
   and the `e2e.sh` lines.
10. **2026-12-12 22:09 CET. S8 not merged.** The route uses the runner token and
    sandbox address check like the other runner routes; the scope check is added
    after S8 merges (per the brief). Done after S8 merged (see "After S8
    merged").
11. **2026-12-12 23:05 CET. Encrypt delivery on the plain runner channel (review
    thread 1; design set by the orchestrator).** Options: TLS for the whole
    runner channel; sealing to a key pair made per container, its public half on
    the sandbox row (I implemented this one first: it also resists active
    tampering, but needs a migration and a key in the container environment); or
    sealing to a key pair the runner makes per request. Choice, per the
    orchestrator: per request, with only `node:crypto`. Reason: it works in the
    default deployment with no migration, no stored key and no new environment
    variable, and it stops passive observers. Active tampering needs raw
    sockets, which recreated sandboxes don't have. The rest of the channel stays
    clear text, and TLS is in "Planned next". Revert: answer the variables in
    clear and drop `publicKey` from the request.
12. **2026-12-12 23:05 CET. Fetch before Setup (review thread 2).** Options:
    refuse to issue the credential while Setup runs, or fetch and register it
    before Setup. Choice: fetch it right before Setup, within the agent startup
    deadline, and keep it in memory until the driver starts. Reason: the value
    is registered before any sandbox output is captured, whatever path Setup
    used to obtain it, and the server needs no new state. Revert: move
    `prepareAgentCredential` back into `startAgent`.
13. **2026-12-12 23:55 CET. Authenticate the recipient key (review round 2,
    thread 1; orchestrator decision).** This supersedes decision 11. Options: a
    label guard (refuse while unlabelled legacy sandboxes run), or sealing to a
    per-sandbox key whose public half the server stores. The orchestrator chose
    the per-sandbox key because it resists active tampering. The per-request key
    added nothing on top, so it is dropped. Cost: migration
    `0022-agent-credential-keys` and one more value in the container
    environment, the same exposure class as the runner token. Revert: go back to
    `63763ab4`'s per-request seal.
14. **2026-12-12 23:55 CET. Refuse once a detach is queued (round 2, thread
    2).** `findDetach` is the durable stop intent; it is checked alongside
    `stopping` and terminal statuses. Revert: drop the check in `forRunner`.
15. **2026-12-12 23:55 CET. Refuse stale runners (round 2, thread 3;
    orchestrator decision).** A new capability, `agent_credential.fetch`, is
    checked when the server delivers `session.attach` for `claude-code`, reusing
    `failUnsupported`. Only attaches are refused, so sessions already running
    from before the upgrade keep working. A session created by an old server
    whose attach was still pending at upgrade time is refused too; the upgrade
    notes cover it. Revert: drop the check in the gateway.
16. **2026-12-13 00:00 CET. Stale-runner refusal limited to keyed sandboxes
    (round 3, thread 1; orchestrator decision).** The presence of
    `agent_credential_key` on the authenticated sandbox row tells this server's
    sandboxes (no token in the environment) from the previous server's (token in
    the environment, old runner). Revert: drop the key check in the gateway.
17. **2026-12-13 00:00 CET. Claim scoped, legacy drain required (round 3, thread
    2; orchestrator decision).** The seal covers the credential response only.
    The unauthenticated control channel is the remaining path for an active
    peer, so the docs require stopping pre-#60 sandboxes before the upgraded
    server starts. Revert: docs only.
18. **2026-12-13 00:30 CET. Squash before the rebase onto S8.** Options: rebase
    the four commits one by one (each rewrote the same README row and protocol
    index, so the same conflicts four times) or squash them first. Choice:
    squash, keeping the scope check as its own commit for review. Revert: the
    earlier commits remain in the PR's push history.

### 2026-12-13 01:26 CET — PR #87 (source control providers, G0): worker decisions

Each entry: context, options considered, choice, reason, and how to revert.

1. **2026-12-12 22:15 CET — Who is an admin.**
   - Context: no role exists; one account.
   - Options: a role column now; "every account"; the first account.
   - Choice: the first account (setup or `ORCH_ADMIN_EMAIL`) is the admin,
     `Me.admin` says so, and other accounts get 403 `admin_required`.
   - Reason: matches ARCHITECTURE's "single admin" and is ready for invitations.
   - Revert: drop `Me.admin` and the code.
2. **22:20 CET — `Me.admin` and `Project.sourceControl` are optional, not
   defaulted.**
   - Context: the compatibility rule asks for defaults, but a default makes the
     field required in the TS output type. That breaks the server's `toProject`
     and `AuthService` literals in a protocol-only PR.
   - Options: a default (breaks typecheck); leave them out (G3 cannot compile
     against them); optional.
   - Choice: optional; absent means "older server".
   - Revert: switch to defaults once G1 sets them.
3. **22:00 CET — `GIT_HOSTS` gains `gitlab` and is now the provider list
   (`PullRequestDetail.host`).**
   - Options: a separate enum.
   - Choice: one list.
   - Reason: a GitLab merge request needs `host: gitlab`; only a server with a
     GitLab connection sends one, and the web app ships with its server.
   - Revert: remove the value.
4. **21:55 CET — Manifest permissions without Actions and Workflows.**
   - Choice: leave both out.
   - Reason: nothing in the server asks for them, and a sandbox token carries
     `contents` only, so workflow pushes were never possible.
   - Revert: add them to `GITHUB_APP_PERMISSIONS` and the schema literals.
5. **21:55 CET — A webhook path per connection (`/api/webhooks/github/:id`),
   active only on an `https` public origin.**
   - Options: one path that tries every secret; select by the App-id header.
   - Reason: each App has its own secret, and the path selects it. GitHub cannot
     reach a plain-http local server, so the server polls there.
6. **22:00 CET — The connection id is reserved at start, and the callback goes
   straight to the installation page.**
   - The reserved id is used in `setup_url` and in the webhook URL.
   - The setup query is never trusted: installations are re-read with the JWT.
   - Reason: GitHub warns that `installation_id` is spoofable, and `state`
     pass-through on the install page is undocumented.
7. **22:05 CET — Base URLs are origins only: `https` with a domain name, or
   `http` to loopback for tests.**
   - Options: allow a path (a GitLab relative URL root).
   - Reason: the host alone then selects a connection.
   - Revert: add path-prefix matching.
8. **22:05 CET — Admin-supplied base URLs are not limited to public addresses.**
   - Reason: a self-managed GitLab or GHES is often private; this is admin
     configuration, like the env variables.
9. **22:10 CET, revised by decision 31 — Matching order.**
   - An App installed nowhere is still listed (last), so the error is
     `repository_unavailable`, not `not_configured`.
   - A provider this version does not know never serves.
10. **22:10 CET — `ORCH_GIT_HOST=none` now only means "no App from the
    environment".**
    - `ORCH_GITHUB_HOST` only sets that App's host.
    - Reason: the fallback must not disable connections made in the app.
11. **22:10 CET — One GitLab connection per base URL; several GitHub Apps per
    base URL.**
    - Reason: a GitLab user's reach is not enumerated, while GitHub
      installations name their accounts.
12. **21:50 CET — GitLab scopes: `api` only** (Dokploy asks for
    `api read_user read_repository`).
    - Reason: `read_user` and `read_repository` are subsets of `api` for API
      use, and the server never uses this token for git.
    - Revert: extend `GITLAB_OAUTH_SCOPES`.
13. **22:15 CET, revised by decisions 28 to 30 — GitLab sandbox credentials:**
    deploy tokens for fetch; a one-hour announced lifetime; revocation at that
    expiry; a date backstop. Push: decisions 28 and 29.
14. **22:15 CET — Secrets are sealed with `ORCH_ENVIRONMENT_KEY` through their
    own HKDF info (`source-control-secrets-v1`), with the connection id and
    field as AAD.**
    - Reason: the task asks to reuse the environment encryption, and the
      separate info gives domain separation.
15. **22:20 CET — GitLab is polled: its connections declare no `webhooks`.**
    - Reason: project hooks need a Maintainer per project, and group hooks need
      Premium.
16. **22:20 CET, revised by decision 32 — GitLab check mapping.**
    - `allow_failure` failures are `neutral`.
    - A blocking manual job is `queued`.
    - An unknown status counts as a failure.
17. **22:20 CET — Unknown `detailed_merge_status` values read as `blocked`.**
18. **22:25 CET — UI words per provider (`changeRequestTerms`, generic fallback
    "change request"); the API keeps "pull request".**
19. **22:25 CET — Deleting a connection does not uninstall or delete anything at
    the provider.**
    - GitLab tokens are revoked best effort.
20. **22:35 CET — Plain gate, not `--e2e`.**
    - Reason: the brief says "gate.sh (plain) on the complete head", and nothing
      the e2e runs changes. The orchestrator's merge trial runs the e2e.
21. **22:45 CET — One line of a server test changes despite "protocol and docs
    only".**
    - Context: the first gate failed at
      `apps/server/src/pull-requests/pull-requests.test.ts:143`, which used
      `gitlab` as its example of an unknown host.
    - Options: not widening `GIT_HOSTS` here; changing the example.
    - Choice: `bitbucket`, which keeps the test's intent.
22. **22:50 CET — The owner's source control design: naming.**
    - Applied as `/api/source-control/...`, with generic routes under
      `/connections` and provider flows under `/<provider>/`.
    - The settings page is `/settings/source-control`.
    - Schemas are named `SourceControl*`; GitHub- and GitLab-specific schemas
      keep their provider names.
    - Options: `/api/scm/...` (an abbreviation the UI would not use);
      `/api/vcs/...` (a VCS is not a provider).
    - Revert: rename the constants (one module).
23. **22:50 CET — A generic, closed `status` with open reasons.**
    - Choice: `connected`, `action_required`, `error`, with reasons
      `install_required`, `install_requested`, `authorization_required`,
      `credentials_rejected`, `authorization_revoked`, `key_unavailable`,
      `host_unavailable`.
    - This replaces the provider-specific statuses (`pending_install`,
      `pending_authorization`).
    - Reason: a client always knows the three states, whatever the provider; a
      new provider adds reasons, which parse.
24. **22:50 CET — Lenient names in responses, strict details for known
    providers, dropped details for unknown ones.**
    - Options: closed enums (a new provider breaks every client); fully lenient
      objects (a leaked secret would be silently accepted for known providers
      too).
    - The union refuses a known provider's name with lenient details, so a known
      provider cannot hide behind the lenient member.
25. **22:50 CET — Wrap `GitHostProvider` now, rename it later.**
    - Options: rename to `GitSourceControlProvider` now.
    - Reason: G1 and G2 both touch that file in parallel; a rename would make
      them conflict for no behaviour.
    - The registry and wrapper are G1's.
26. **22:50 CET — No `vcs` field on `session.attach` and no new runner
    capability now; only the naming rule.**
    - Reason: additive later, and nobody would send or read it today.
27. **22:50 CET — `listBranches` is not added to the capability `branches`.**
    - Reason: no caller lists branches yet; `getBranch` covers today's use.
28. **23:15 CET, superseded by decision 29 — Review (P1): no GitLab push
    credential until GitLab can confine one.**
    - Context: a project access token's bot is an internal user that can clone
      every Internal project of the instance, so `write_repository` reaches
      beyond the session's repository. The runner's check does not change what
      the token can reach.
    - Options considered:
      - **(a)** Project access tokens as specified. Unsafe.
      - **(b)** Project access tokens created by an External connected user.
        GitLab does not document that such bots are External.
      - **(c)** An admin connection that marks each bot External and checks it
        before handing the token out. It needs a GitLab admin token stored on
        the server.
      - **(d)** Per-session read-write deploy keys over SSH. Confined by GitLab,
        but they need SSH in the runner and a new credential shape.
      - **(e)** Push unavailable on GitLab.
    - Choice: (e) now, with (d) specified as the path to push.
    - Implementation: the capability `repository_credentials` splits into
      `repository_fetch` and `repository_push`; GitLab declares only fetch;
      `grantableRepositoryAccess` caps a credential's access by the connection's
      capabilities.
    - Revert: add `repository_push` to GitLab's profile once a confined
      credential exists.
29. **23:25 CET — Review round 1 (orchestrator): GitLab push under a verified,
    provider-enforced confinement, else unavailable with a reason.**
    - Context: the orchestrator asked for push wherever a confinement can be
      verified at connection time, reported as a capability, with a clear reason
      elsewhere.
    - Choice: `no_internal_visibility` on gitlab.com, and `external_bot` as an
      opt-in needing an administrator's authorization with `admin_mode`. The
      External flag is verified per token before hand-out.
    - Elsewhere: the limitation `push_not_confined` or `admin_required`, and
      workers fetch only.
    - Options rejected:
      - **Bots of External creators:** that they are External is undocumented.
      - **Checking for Internal projects:** whether an instance has none is a
        point-in-time observation, not enforcement.
      - **Deploy keys:** they need SSH, so they are a follow-up.
    - Revert: drop a confinement from `GITLAB_PUSH_CONFINEMENTS`.
30. **23:25 CET — Review (P2): every sandbox token is revoked at its advertised
    `expiresAt`** (a job in the issuance transaction).
    - A push request after that revocation creates a fresh token; one before it
      rotates the session's token.
    - Reason: a session that pushes once and stays open must not keep a valid
      token until the date.
31. **23:25 CET — Review (P2): ranking by coverage of the repository itself,
    with a fallback to the next same-host connection on GitHub's "not
    installed".**
    - The server keeps each installation's selected repositories, up to 1,000;
      beyond that, coverage is `account`.
    - Options: fallback only, without stored selections. That costs a failing
      lookup on every use of a repository a new App does not include.
    - No fallback on other errors: an outage never silently switches Apps.
32. **23:25 CET — Review (P2): GitLab checks from the merge request's head
    pipeline only.**
    - From 17.9: statuses filtered by `pipeline_id`. Before: the pipeline's jobs
      and trigger jobs, without external statuses, which cannot be scoped there.
    - The version comes from `GET /version` at each check (`details.version`).
33. **23:25 CET — A generic `limitations` field on connections and
    `Project.sourceControl`.**
    - It holds a capability of the provider the connection does not declare, a
      reason (`push_not_confined`, `admin_required`, `webhook_secret_missing`)
      and a message.
    - Reason: "a clear status reason" for push without turning a working
      connection's status into an error.
34. **23:45 CET, refined by decision 37 — Review round 2 (P2): a refused push
    credential falls back to read access, remembered per repository.**
    - Context: gitlab.com declares push, but a Free namespace has no project
      access tokens. A worker asks `push` even to clone, so a refusal left it
      with no credential.
    - Choice:
      - A refusal-class failure (`forbidden`, `not_found`, `validation`) answers
        the same request with a read credential.
      - The refusal is recorded per connection and repository for an hour, so
        later push requests get read access directly and the project shows
        `push_refused`.
      - It applies to every provider.
    - Options rejected:
      - **Predicting the tier per namespace:** not available to a non-owner, and
        GitLab's refusal is the authority.
      - **Falling back on any error:** an outage would silently downgrade.
    - Revert: answer `forbidden` again (drop the fallback).
35. **23:50 CET — Review round 2 (P2): removing a connection keeps its
    authorization until its sandbox tokens are settled.**
    - Choice: `DELETE` takes the connection out of use at once (no issuance,
      ranking, sync or listing). Its sealed authorization stays for cleanup
      only, until every outstanding token is confirmed revoked or past the
      provider's own expiry.
    - The revocation jobs retry with backoff (30 s doubling to 15 min).
    - The cleanup job then revokes the GitLab grant and deletes the secrets. A
      failing grant revocation is retried for a day, then logged.
    - GitHub tokens cannot be revoked by id, so their rows wait for the token's
      hour.
    - Options rejected:
      - **Revoking every token synchronously in the `DELETE`:** a slow or
        failing GitLab would block or half-do the removal.
      - **Deleting at once:** the review's finding.
36. **23:50 CET — Review round 2 (P2): checks are looked up by pull request, not
    by commit.**
    - `PullRequestChecksSource` is reported by `getPullRequest`. For GitLab it
      is the head pipeline's project, id and own commit, so merged-results
      pipelines are covered.
    - It is passed to a new provider operation, `listPullRequestChecks`, which
      the pull request sync calls with the pull request it just read.
    - `listCheckRuns` and `getCombinedStatus` remain GitHub's implementation
      details.
    - The type is in the protocol because G1 (the sync) and G2 (the GitLab
      provider) implement the two sides in parallel.
37. **00:25 CET (2026-12-13) — Review round 3 (P2): only repository-wide
    refusals are recorded.**
    - Context: GitLab answers 400 (`validation`) when a trial namespace already
      holds its one project access token. Decision 34 recorded that for the
      whole repository, which blocked every worker, the token's holder included.
    - Choice: `pushCredentialFailureScope`.
      - `repository` (`forbidden`, `not_found`): read fallback, and recorded for
        the repository.
      - `request` (`validation`): read fallback for that request, nothing
        recorded.
      - null (outages, `unauthorized`): no fallback.
      - An External flag that does not stick is request-scoped and triggers a
        connection check.
    - Revert: record `request` failures again.
38. **00:30 CET (2026-12-13) — Review round 3 (P2): a 404 settles a token
    revocation only when it identifies the token as missing.**
    - Context: GitLab answers `404 Project Not Found` when the connection's user
      lost the project, before it looks the token up, and the token may still
      work.
    - Choice: `sandboxTokenRevocationState`. A revocation is settled on a 2xx,
      on a 404 confirmed by a lookup (the project answers, and the token is
      absent or inactive), or once the token's provider expiry passes. Otherwise
      it stays pending, and a removed connection keeps its grant.
    - Options rejected:
      - **Parsing GitLab's 404 message:** its wording is not a documented
        contract.
      - **Treating every 404 as pending:** a deleted project would then hold the
        grant until the date. The expiry bound covers that case anyway, but a
        confirmed absence settles sooner.

### 2026-12-13 01:48 CET — PR #88 (orchestrator home agent and fake orchestrator approval, B1): worker decisions

- **2026-12-13 00:05 (Europe/Paris): where the home gets its agent.** Context:
  the composer must show the project's orchestrator agent, but the project is
  read separately from the home. Options: (a) the home sends no agent fields
  unless the user picks some, and the server resolves the role's agent; (b) the
  home shows the role's agent and sends it explicitly; (c) the home reads the
  project itself, or the page waits for both reads. Choice: (b), with the page
  waiting for both reads and passing the agent. Reason: the session runs with
  exactly what the composer shows, the existing mismatch flow (`verifySettings`)
  stays as it is, and the home never mounts with a guessed agent. It follows
  settings changes until the user picks something. Revert: revert `65a29cca`.
- **2026-12-13 00:59: stale settings on the home (review round 1, first
  answer).** I subscribed the home to the project stream (`4da057d6`). It was
  superseded at 01:20 by the orchestrator's decision below; the subscription is
  removed.
- **2026-12-13 01:20: send only the fields the user changed (decided by the
  orchestrator for PRRT_kwDOWOyWxM7DXO6L).** Context: the home must never post a
  stale agent or approval mode. Choice (orchestrator): omit the unchanged fields
  so the server resolves them at creation; optionally re-read the project on
  focus; no second SSE on the chat route. My implementation choices: (a) the
  picker counts as one choice (driver, model and effort sent together once the
  user changed any of them), because a lone model sent with the role's driver
  could pair a model with another driver if the settings changed meanwhile; (b)
  keep `verifySettings` for every field, so a prompt never goes out under
  settings the user did not see, even when the project's current settings are
  more permissive than what was shown; (c) rely on the existing focus refetch of
  the project query rather than a new poll. Revert: revert `ecf032fd` (then the
  home sends all fields explicitly again, as in `87d403da`).
- **2026-12-13 00:10: home loaded but project read failed.** Options: show the
  home with a fallback agent, or an error with Retry. Choice: the error with
  Retry. Reason: a fallback would send a different agent than the project's.
  Revert: part of `65a29cca`.
- **2026-12-13 00:30: issue 2, not a bug as described, but fix the 2-minute
  cancel.** Context: no immediate cancel on `origin/main`, in the real stack or
  in the runner. The only automatic cancel is the fake driver's 120 s git
  deadline applied to orchestrator commands. Options: (a) report "not a bug"
  only; (b) remove that deadline for orchestrator commands; (c) give them a
  longer deadline. Choice: (b). Reason: the command already bounds itself except
  while a user decides, and a deadline there cancels the approval behind the
  user's back. The fake driver's own permission requests also wait without
  limit. Revert: revert `87d403da`.
- **2026-12-13 00:30: how to test it without a 2-minute test.** Choice: make the
  git deadline a test-only constructor parameter of `FakeAgentDriver`, which
  already takes a test-only `usage`, and test with a 200 ms deadline and a
  `create_worker` stub that answers after 1 s. Reason: the test fails on the old
  behaviour (`['completed', 'failed']`) and passes now. Revert: part of
  `87d403da`.

### 2026-12-13 02:04 CET — PR #89 (live browser frame rate cap, QW5): worker decisions

1. **2026-12-13 00:55 CET. Algorithm.** Context: the cap has to drop the excess,
   never queue it, and leave a normal screencast smooth even when frames arrive
   bunched by the network. Options: fixed one-second window counter; minimum
   interval between frames (the runner's own rule); token bucket. Choice: two
   token buckets (frames, bytes) with one second of burst each. Reason: a fixed
   window lets 2× the cap through across a window boundary. A minimum interval
   drops legitimate frames that arrive bunched by the network. A token bucket
   gives a hard bound (`limit × (1 + t)`) and absorbs jitter. Revert: replace
   `FrameRateLimiter.admit` with another rule; callers only see
   `admit(bytes, now) → boolean`.
2. **2026-12-13 00:55 CET. Defaults 20 frames/s and 8 MiB/s.** Context: they
   must keep a normal screencast smooth. The runner sends at most
   `MAX_BROWSER_FRAME_RATE` = 10 frames/s of at most 540,676 bytes each, so
   about 5.2 MiB/s at worst. Options: exactly the runner's limits; 2× / ~1.5×
   headroom; much higher. Choice: 2× the frame rate and 8 MiB/s (≈1.55× the
   runner's worst case). Reason: the runner's legitimate maximum, even bunched,
   never meets the cap (the unit and integration tests check this), while a
   flood is bounded to 8 MiB/s per stream instead of the link speed. Revert:
   change `DEFAULT_RELAY_*` in `frame-rate-limiter.ts` and the two lines in
   `.env.example` / `docker-compose.yml`, or set the env vars.
3. **2026-12-13 00:55 CET. Scope of one "stream".** Context: the server picks a
   new `streamId` at every start, for example after a runner reconnects.
   Options: a fresh allowance per stream id; one per watched session (the
   `Watch`, alive while the session has viewers). Choice: per watched session,
   kept across the stream ids started for it. Reason: a runner that reconnects
   must not get a fresh one-second burst each time. Revert: create the limiter
   in `BrowserRelay.start` instead of when the `Watch` is created.
4. **2026-12-13 00:55 CET. Dropped frames are not kept as `latest`.** Options:
   keep a dropped frame as the latest picture for viewers who join later (no
   network cost), or drop it fully. Choice: drop fully. Reason: "dropped" then
   means one thing, and viewers only ever receive frames that passed the cap. A
   normal stream never meets the cap anyway. Revert: move `watch.latest = data`
   before the `admit` check.
5. **2026-12-13 00:55 CET. Only frames that pass the checks count.** Context:
   the session and stream are only known after `decodeBrowserFrame`. Options:
   count every binary frame per connection before decoding; count per stream
   after the checks. Choice: per stream after the checks, as the brief says.
   Reason: invalid or foreign frames already cost no relay work, just a decode
   of at most 16 KiB of metadata. A per-connection pre-decode cap is listed as a
   follow-up. Revert: n/a.
6. **2026-12-13 00:55 CET. Log interval as a constant (10 s), not a setting.**
   Reason: the brief asks for settings for the cap only. The log is diagnostic,
   and one line per 10 s per stream is cheap. Revert: turn
   `DROPPED_FRAMES_LOG_MS` into a setting.
7. **2026-12-13 01:00 CET. Existing integration tests run with raised caps; the
   new ones restart the server.** Context: `browser.int.test.ts` "does not let a
   slow viewer delay a fast one" sends 60 × 300 KiB frames at ~66 frames/s on
   purpose, faster than a runner may, to fill a stalled socket. Options: change
   that test; raise the caps for the file's server and test the cap on a
   restarted server (the pattern of `resource-limits.int.test.ts`); a new file
   duplicating the viewer helpers. Choice: the file's server gets
   `ORCH_BROWSER_RELAY_MAX_*` raised out of the way (the old behavior exactly).
   The `frame rate cap` describe restarts the server on the same database with
   the **defaults**, and `byte cap` restarts it with a byte cap of 2 × the
   largest frame. Reason: no existing test is weakened, the defaults are tested
   end to end, and the byte flood is deterministic. With the defaults the byte
   cap binds only by a thin margin within a burst, so a test there would depend
   on timing. Revert: drop the overrides and the two describes.

8. **2026-12-13 01:28 CET. Charge the kept startup picture when it is shown
   (review thread on `onFrame`).** Context: the first version charged a picture
   that overtook the `screencast_start` answer when it arrived, but showed it
   only when the runner answered, and the runner chooses when. With a 1 frame/s
   cap, a runner could wait for the allowance to refill and then answer, and the
   viewer got the kept picture plus the next frame in one burst. Options: charge
   it on arrival and again at release; charge only at release. Choice: charge at
   release only. While a stream starts, frames only replace the kept picture,
   which is not relayed then. Reason: the cap is about what is relayed. Charging
   twice would hide the first picture at low caps, and frames that are not
   relayed cost a decode, like the frames that fail the checks (decision 5). A
   released picture that doesn't fit is dropped and not kept. The replay of
   `latest` to a viewer who joins a running stream stays uncharged: the user
   triggers it, not the runner. Revert: move the `admit` call in `onFrame` back
   above the starting branch, and remove it from `start()`.

### 2026-12-13 02:14 CET — PR #90 (attachment follow-ups, QW4): worker decisions

All on 2026-12-13, Europe/Paris.

1. **00:56, size of the per-session inline total.**
   - Context: inline files are resent with every request of the conversation;
     the brief asks for a session total.
   - Options: larger than one prompt (for example 32 MiB, fine for the
     first-party API's 128 MB but above Bedrock's 20 MB and the 30–32 MB of the
     other platforms); equal to the per-prompt budget; smaller.
   - Choice: equal to the per-prompt budget, 12 MiB (16 MiB of base64).
   - Reason: the worst request already accepted for one prompt stays the worst
     for the whole conversation, under the smallest documented request limit (20
     MB) with room for text.
   - Revert: change `MAX_INLINE_SESSION_BYTES`.
2. **00:57, a per-session count of image and PDF blocks (beyond the brief).**
   - Context: above 20 image (and, on some platforms, document) blocks in one
     request, history included, the API applies a stricter dimension limit to
     every image, so an older image that was fine can fail every later request.
   - Options: ignore; cap at 20 per session; apply the stricter limit to every
     image.
   - Choice: at most 20 inline image or PDF blocks per session; later ones are
     linked.
   - Reason: same history problem as the byte total, one counter. Images Claude
     Code itself adds (tool results) are not visible to the runner (see "Not
     verified").
   - Revert: remove the `visuals` check in `promptBlocks`.
3. **00:58, the per-image size limit.** The brief says "keep the 5 MB image
   limit". The per-file inline limit stays 3 MiB: its base64 (4 MiB) is under
   the 5 MB per-image limit of Bedrock, the smallest documented (the first-party
   API allows 10 MB). Not raised. Revert: n/a.
4. **00:58, images whose dimensions cannot be read are linked.**
   - Options: embed them as before; link them.
   - Choice: link, also when the header does not match the media type.
   - Reason: the brief's "otherwise link them", and an image the API cannot
     decode would stay in the conversation and fail every later request. Reading
     the header costs nothing: the driver already reads the file to embed it.
     The driver tests' fake images became real PNG headers.
   - Revert: treat `readImageSize(...) === null` as embeddable in
     `promptBlocks`.
5. **00:59, when the session budget is charged.** When the prompt blocks are
   built, before the request, even if the turn is cancelled before it is sent.
   Conservative: the budget can only be under-used. Revert: charge after
   `session/prompt` returns.
6. **01:00, staging layout and reuse check.**
   - Options: per-prompt directories plus links to earlier copies; one directory
     per session trusting the file name; one directory per session re-hashing
     the file before reuse.
   - Choice: `attachments/<id><ext>` per session, re-hashed (size, then SHA-256)
     before each reuse.
   - Reason: agents receive the path (Claude `resource_link`, Codex file path)
     and may edit it; hashing at most 250 MiB locally is cheap next to a
     download, and a mismatch is downloaded again.
   - Revert: restore the `mkdtemp` per prompt in `prepare`.
7. **01:00, the staged bound and what goes first.**
   - Options: refuse a prompt above the bound (blocks the user); no eviction
     (unbounded); evict least recently used files the prompt does not name.
   - Choice: LRU eviction (mtime, refreshed on reuse) to
     `MAX_STAGED_ATTACHMENT_BYTES` = 2 × `MAX_PROMPT_ATTACHMENT_BYTES` = 500
     MiB, in `packages/protocol` beside the other runner download limits. A
     prompt's own files are never evicted (a prompt is at most 250 MiB).
   - Reason: bounded volume use without refusing work. Cost: an earlier turn's
     link to an evicted file no longer resolves for that conversation.
   - Revert: raise the constant, or skip `makeRoom`.
8. **01:01, a failed prompt keeps the files it completed.** Before, the whole
   per-prompt directory was removed. They are verified, counted in the bound,
   and a retry reuses them. Revert: delete the batch's completed paths in the
   `catch` of `prepare`.
9. **01:02, the start-up cleanup also removes the older `attachments-*`
   directories.** A partial one cannot be told from a complete one, and after a
   restart both drivers start a new conversation (Claude `session/new`, Codex
   `thread/start`), so nothing refers to them. Complete files of the new layout
   stay, for reuse. Revert: drop the `LEGACY_DIR_PREFIX` loop in
   `removeStaleAttachments`.
10. **01:04, delete semantics and error codes.**
    - Options: delete any attachment and let the runner get `not_found`; refuse
      once named (409); protocol-level soft delete.
    - Choice: refuse once named (`in_use`, 409), allow pending and unnamed ready
      rows. A pending row deleted mid-upload makes that upload fail with 500 and
      store nothing (the existing "row vanished" path). A malformed id answers
      404 `not_found` rather than 400, so every error of the route is an
      `AttachmentDeleteError`. Dedicated protocol codes rather than reusing the
      artifact upload error (#76's note).
    - Reason: a named attachment is part of the session history and a queued
      prompt may still need its bytes.
    - Revert: drop `where referenced_at is null` (and the 409).
11. **01:05, composer wiring (beyond the server route).** The brief names the
    composer for verification; without a caller the route would be unused.
    Removing an uploaded draft file sends the DELETE and ignores its errors
    (retention deletes the file 6 hours later anyway). A file removed while
    uploading is aborted, not deleted: it has no id yet. Revert: remove the
    `discard` call in `use-attachment-drafts.ts`.

12. **01:33, locking the files of a pending prompt (review round 1).**
    - Context: the session composer keeps its chips editable while a prompt is
      sent, and removing one now deletes it on the server.
    - Options: refuse in the hook's `remove` (the hook does not know which
      prompt is pending); lock the whole chip list while sending, like the "New
      task" composer (the reviewer asked to keep new files editable); lock the
      pending prompt's draft keys in `SessionComposer`.
    - Choice: per-key lock from `send.variables.draftKeys` while
      `send.isPending`: Remove disabled through `AttachmentChips`' new `locked`
      prop, and ignored by the handler.
    - Revert: drop `locked` and the guard in `SessionComposer`.
13. **01:34, an unreadable staged file is a cache miss (review round 1).** Any
    error while hashing or touching a staged file, other than an abort, deletes
    it and downloads it again; a failure to delete it still fails the turn.
    Revert: remove the `try` in `reuseVerified`.

### 2026-12-13 03:58 CET — PR #93 (real-Chromium tests on hosted CI, X14): worker decisions

1. **2026-12-13 02:15 — Where to absorb the slow first start.**
   - Options considered:
     - raise the product's handshake or start timeouts (out of scope, product
       code);
     - only raise the fixture budgets (they can't reach the runner's fixed 5 s
       handshake);
     - make the tests independent of the first one;
     - warm Chromium up before the tests.
   - Choice: a warm-up before the first test, plus a readiness wait in the
     fixture launcher on CI only.
   - Reason: the evidence above shows a one-time cost per machine. The warm-up
     pays it outside any test, under its own budget. The readiness wait is a
     safety net if a later start also stalls.
   - Revert: remove `warmUp`, `devToolsReady`, the file-level hook, the
     `slowStart` branch of the launcher, and the `ci.yml` line.
2. **02:15 — The tests still build on the first one.**
   - Options considered:
     - rewrite the `started`-count and history assertions relative to each
       test's start;
     - give each test its own session.
   - Rejected:
     - Relative counts would miss a browser that crashed and restarted between
       two tests (for example during the screencast tests). That weakens what
       the tests check.
     - A session per test would add a cold start to every test and change what
       the first test checks.
   - Choice: the slow start now happens in the warm-up, before any test, so it
     cannot cascade. If Chromium really fails, the warm-up fails the file with
     one clear message.
   - Revert: n/a.
3. **02:15 — An explicit CI flag rather than `CI=true`.** Same pattern as
   `ORCH_TEST_BROWSER_NO_SANDBOX` from PR #63. The flag is visible in `ci.yml`.
   Local runs and the merge gate keep the usual budgets, and setting the flag
   reproduces the CI behavior locally. Revert: drop the `ci.yml` line; the
   budgets fall back to the local values.
4. **02:15 — The warm-up runs everywhere; the readiness probe runs only with the
   flag.** The warm-up costs about 0.5 s locally and also helps a loaded local
   gate. Without the flag, the runner's own 5 s handshake still meets a freshly
   started browser exactly as before, so local runs exercise the product path
   unchanged. Revert: register the hook only when `slowStart` is set.
5. **02:31 — A gate failure in `agent-credential.test.ts`, a file this PR does
   not touch.**
   - Context: the first gate run failed there ("Timed out waiting for cue
     started").
   - That one file run 8 times on this branch: 8/8 passed. On a clean
     `origin/main` (`64e949a2`): 7/8, with the same test and the same error at
     about 11.2 s.
   - Choice: the flake already exists on `main`, so I re-ran the gate as the
     rules allow. This PR leaves that test alone; see Follow-ups.
   - It failed again in the first gate on `e155dd23` (same test, same error),
     and I re-ran that gate too. This PR changes only `browser-real.test.ts`
     (one more short Chromium start, and a 15 s ping inside that file's own
     harness).
6. **03:00 — Review finding 1 (the readiness wait could outlast the cold
   navigation).**
   - Reproduced on `70dd5581`: every start delayed 40 s, handshake held 16 s.
     The first test failed with "The browser did not open in time", and the
     history test followed.
   - Choice: derive the cold navigation, the fake server's wait and the test
     timeout from the launch and readiness budgets. The local values stay the
     same.
   - The reproduction also showed that the fake server sent no pings: the runner
     dropped a connection silent for 45 s, and with it the navigation's answer.
     Choice: ping every 15 s like the server's gateway, rather than raising the
     runner's dead-connection timeout in the harness, so the fixture behaves
     like production.
   - Revert: restore the literal 45 s / 55 s / 60 s / 120 s and
     `Harness.create()`.
7. **03:00 — Review finding 2 (a failed warm-up threw in the suites'
   teardown).**
   - Choice: the reviewer's suggestion, one file-level hook. When it fails,
     Vitest runs none of the suites. This replaces my first fix (`70dd5581`:
     early returns in two `afterAll` hooks) and removes the memoized per-suite
     hooks.
   - Revert: per-suite `beforeAll(() => warmUp(…))` hooks.
8. **03:40 — The agent-credential flake is a race, not slowness.**
   - Context: in the gate failure the test took 11.4 s. Everything before the
     cue took about 1.4 s, then the 10 s wait for "cue started" ran out.
   - Options considered: raise the wait (it would never end: the rejected cue
     never runs); wait for a readiness event (a restart emits none:
     `restartAttached` calls `enableModelReports()` without an event); send the
     cue again while the runner answers "Session is not ready".
   - Choice: send it again, and bound the waits by 60 s, so a loaded machine
     only makes the test slower.
   - Revert: restore the single `sendCommand(cue(…))` and the default waits.
9. **03:55 — The missing-host check keeps a real name lookup.**
   - Options considered: a name Chromium rejects without any lookup, or a longer
     navigation budget on CI.
   - I tried a 64-character label (one more than DNS allows). Debian's Chromium
     156 (the sandbox image) fails it in 14 ms with `ERR_NAME_NOT_RESOLVED`,
     even with a resolver that never answers. Google Chrome 159 rejects the same
     URL with `ERR_INVALID_URL`. The result depends on the browser version, and
     accepting both errors would weaken the check.
   - Choice: keep `no-such-host.invalid` (`ERR_NAME_NOT_RESOLVED` on every
     version) and give navigations 20 s with the CI flag. A resolver that never
     answers takes about 10 s (measured below). Locally the budget stays at 2.5
     s, so `/hang` fails fast.
   - Revert: `navigationTimeoutMs: 2500` and the default fake-server wait.
10. **03:55 — Teardown with unset state.** As the orchestrator asked: the two
    `afterAll` hooks copy `h`, `pages` and `bundles` into an object with
    optional fields and clean up only what exists. That keeps the lint rule
    against unnecessary conditions satisfied without widening every use. Revert:
    the direct `h.cleanup()` calls.

### 2026-12-13 04:18 CET — PR #94 (one-click GitHub App and source control connections, G1): worker decisions

Times are Europe/Paris, 2026-12-13.

1. **00:55 — The shared foundation is built here, in two generic commits, and
   cherry-picked verbatim by G2 (GitLab).**
   - Context: G1 and G2 need the same store and registry.
   - Options: each builds its own; G2 writes it.
   - Choice: G1 builds F1 (`82a45352`) and F2 (`01e14aa9`); neither is amended.
     Whichever PR merges first, the other drops them at rebase.
   - Revert: n/a.
2. **01:00 — Schema shape agreed with G2.**
   - Generic tables keyed by provider. `reach jsonb` (null: reaches what its
     user can) and `vcs` are added to G2's proposal.
   - No foreign key on `connection_id` of issuances and push refusals: the
     environment's connection has no row.
   - Revert: drop the migration.
3. **01:05 — A second key derived inside `parseEnvironmentKey` (HKDF info
   `source-control-secrets-v1`), and seal/open by purpose.**
   - Options: a new key variable; the environment-values key itself.
   - Reason: the contract asks for reuse of `ORCH_ENVIRONMENT_KEY` with domain
     separation.
   - Revert: remove `sourceControlKey`.
4. **01:10 — `SourceControlProvider` exposes nullable operation groups per
   capability.**
   - Options: the raw `GitHostProvider` plus `has()`.
   - Reason: an operation a connection does not declare cannot be called by
     mistake.
5. **01:15 — The client cache is keyed by connection id and `updated_at`.**
   `updated_at` changes only with configuration or secrets; checks write
   `checked_at` and status. So the token and ETag caches survive hourly checks.
6. **01:20 — The fallback signal is `GitHostError.notInstalled`.** It is set
   only for GitHub's 404 on `GET /repos/{o}/{r}/installation`; any other failure
   never switches connections.
7. **01:30 — The environment's App is a kit-provided connection whose last check
   is kept in server memory.**
   - Context: the contract says it has no row.
   - Until its first check its reach is unknown (null), so it ranks as before
     connections existed.
   - The periodic scan treats it as checked at start, so no automatic GitHub
     call happens in the first hour. Integration tests count GitHub requests in
     short windows, and a background check could make them flaky.
   - Options: a row for it; a check at start.
   - Revert: call `check(ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID)` at start.
8. **01:35 — The GitHub kit reuses the existing `GIT_HOST_PROVIDER` instance as
   the environment App's client.** One token cache. `GIT_HOST_PROVIDER` now only
   means "the `ORCH_GITHUB_*` App's client".
9. **01:45 — The credential route ranks connections before its transaction.**
   - Context: a burst test deadlocked the pool of 10: each request held a
     transaction connection while asking the pool for another.
   - A session's repository URL never changes; the transaction checks it is
     still the one ranked.
10. **01:50 — The sync gates by host, as credentials and opening always did.**
    - Before, it read any `https://HOST/OWNER/NAME` and compared GitHub's
      answer.
    - A repository no connection serves keeps the sync's existing result,
      `unsupported` (not read). Such rows are made due again when a connection's
      `updated_at` passes their `sync_error_at`, and once at server start.
    - `pull-requests.int.test.ts` and `pull-requests-wiring.int.test.ts` now set
      `ORCH_GITHUB_HOST: 'github.example'`, the host of their repositories, like
      the credential and opening tests. Without it their App's host was the
      fake's `127.0.0.1:port`. Setup only; no assertion changed.
    - Revert: map `not_configured` to an error state instead.
11. **01:55 — `GET …/pull-request` 501 wording.** The old message ("No git host
    is configured on this server") when the server has no connection at all. "No
    source control connection serves this session's repository" when connections
    exist but none serves it.
12. **02:00 — `Me.admin` is the first account by (`created_at`, `id`), computed
    per request in the login lookup.**
13. **02:05 — `Project.sourceControl` is set on the project REST answers
    (create, list, get, update), not yet in the project stream.** The stream
    compares project frames; follow-up.
14. **02:05 — The session stream's safety poll re-reads the pull request on
    every safety tick.** Connections now come and go at runtime.
15. **02:10 — Removal and cleanup.**
    - `DELETE` marks `removed_at`, deletes open flows and queues
      `source_control.cleanup` at the latest outstanding token expiry; a scan
      runs every 15 min.
    - Outstanding means: issued, not settled,
      `coalesce(provider_expires_at, token_expires_at) > now()`. That is a
      superset of G2's proposal, so GitHub tokens also wait for their hour, as
      the contract says.
    - A failing `revokeGrant` is retried for a day.
16. **02:10 — The GitLab token revocation hook calls
    (`SANDBOX_TOKEN_REVOCATIONS`) are left to G2.** Their types live in G2's
    unmerged commits. G2 adds the 3 calls on top of F2 (issue wrap, settle,
    removal).
17. **02:20 — Manifest form page** (orchestrator decision, option a).
    - `GET /api/source-control/github/manifest/form?state=`: served once, to the
      admin who started the flow.
    - Its own CSP:
      `default-src 'none'; script-src 'nonce-…'; form-action <base URL>; base-uri 'none'; frame-ancestors 'none'`,
      `no-store`, `Referrer-Policy: no-referrer`.
    - The manifest lives in a GitHub-only table, in a separate migration, so the
      shared foundation migration stays untouched.
    - The state stays valid for the callback.
18. **02:25 — Browser routes (form, callback, setup) take no login guard and
    read the login themselves.** A browser coming from GitHub always gets a 303
    to the settings page, never JSON.
19. **02:25 — Callback details.**
    - The state is consumed first; a malformed code then ends the flow with
      `conversion_failed`.
    - The installation page is GitHub's `html_url` only when it is on the flow's
      base URL, else built from the slug.
    - The stored connection is `checked_at = now()`: the conversion answer is
      GitHub's current state.
20. **02:25 — Setup details.** An unknown connection goes to the settings page
    without a query. Without an admin login: `error=admin_required` and nothing
    is read. `setup_action=request` sets `install_requested`, kept by the check
    while nothing is installed.
21. **02:25 — Selected repositories are listed with an installation-wide token
    limited to `metadata: read`.** Never cached, never handed out, registered
    for redaction. Up to 1,000 repositories; beyond, the selection is unknown
    (`account` coverage).
22. **02:25 — `GET options` lists only the providers this server has a kit
    for.** GitLab appears with G2's kit.
23. **02:25 — A malformed connection id answers 404 `not_found`, not 400.**
24. **02:25 — The fake GitHub's `addRepository` now joins every installation of
    the owner (it joined the first).** Identical with one App.
25. **03:00 — Review (P2): the manifest conversion code is treated as a
    credential until GitHub consumes it.**
    - Context: a network failure leaves the code valid, and the conversion's
      error message named the request path, code included, which the callback
      logged.
    - Choice: fixed at the source, `GitHubAppClient.convertManifest`. The code
      is registered for redaction for its hour before the call, and every
      failure is rethrown with `{code}` in its place.
    - Options: dropping the message from the callback's log only (other callers
      would still see it).
    - Revert: drop the catch in `convertManifest`.
26. **03:20 — Review (P2): the callback counts the connection limit again under
    the connections lock.** Over the limit it stores nothing and redirects with
    `error=internal` (no `limit_reached` among the callback errors); the log
    names the App to delete on GitHub.
    - Options: reserve capacity at start. Rejected: abandoned flows would block
      the last slot for an hour.
27. **03:25 — Review (P2): a token issued for a connection removed meanwhile is
    recorded, never handed out.**
    - The issued token's settle shares-locks the serving connection row.
    - A `pending` request counts as outstanding for an hour
      (`PENDING_ISSUANCE_MS`). Before, the cleanup queued at removal could
      delete the connection and its secrets while the provider was still
      issuing.
    - `docs/protocol.md`, "Removing a connection", is corrected to say so.
    - Revert: drop the lock and the pending clause.
28. **03:30, revised 03:50 and 04:05 — Review (P2, two rounds; orchestrator
    decision): no timing of transactions or locks can leave a pull request
    unsynced.**
    - Round 1 added a one-minute margin between a connection's `updated_at` and
      the row's result. Round 2 showed it still depends on the age of the
      connection's transaction.
    - Now two independent mechanisms (`e27ace5d`, `088de709`):
      1. **Bounded backoff:** a repository no connection served is looked at
         again after 1 min, doubling up to 1 h (`unservedRetryMs`). No provider
         is asked; only the connections are read.
      2. **Matching:** every dispatcher pass ranks those rows (up to 500)
         against the connections visible now, the environment's App included. It
         makes due at once those whose head follows `change_requests`.
    - The sync records why a row is `unsupported`. A repository the host places
      elsewhere keeps no next read.
    - The unserved assertion of the existing "repository elsewhere" test expects
      the bounded look instead of `next_sync_at: null`. `docs/protocol.md` (the
      `not_configured` table) says so.
    - Options: a timestamp captured before the read (same flaw).
29. **04:25, extended 04:40 — Review (P2, round 3; orchestrator decision): rows
    an earlier release stored `unsupported` with no next read are
    re-evaluated.**
    - Context: the release before connections stored a repository found on
      another host with the same message and `next_sync_at` null. Neither the
      wake-up nor the dispatcher reached it.
    - Choice: migration `0023` makes them due once (`1a71e5e3`), so they enter
      the new path: read through a serving connection, or the backed-off look.
    - The wake-up also takes rows with that message and a null `next_sync_at`
      (`28d106cd`), for rows an older server writes during a rolling upgrade.
      This release always gives an unserved row a next look, so only legacy rows
      match.

### 2026-12-13 04:22 CET — PR #91 (source control settings page, G3): worker decisions

- **2026-12-13 01:05 (Europe/Paris), where the page lives.** No admin or
  instance settings existed. Options: a tab of the project settings modal (wrong
  scope), a modal over any page, or a page at the contract's
  `/settings/source-control`. Chose the page, drawn like the settings modal
  (sections nav + section): the browser callbacks 303 to that path, and the nav
  leaves room for later instance settings. Revert: delete
  `features/source-control/` and its fixtures.
- **01:10, entry point.** Options: a sidebar nav item (nav items cannot be
  hidden per user), a second gear in the footer (ambiguous next to the project
  gear on project pages), a menu on the account (changes "Log out"). Chose a
  footer link "Instance settings" with a sliders icon (feature-local icon,
  Lucide `settings-2`, as `SettingsIcon` does), shown only for
  `Me.admin === true`; the shell documents the footer for "account, phone,
  settings". Revert: drop the `sidebarFooter` entry in `register.ts`.
- **01:12, who sees what.** `Me.admin` absent = not an admin (protocol) → no
  entry; the page at its URL still asks the server and shows "does not manage …
  yet" (404 without a source control code, or 501) or "only an admin" (403).
  With `admin === false` the page sends no source control request. Revert:
  `InstanceSettingsLink.tsx`, `SourceControlContent`.
- **01:15, GitHub manifest POST** (superseded at 01:55). First version: the
  hidden form posted from the SPA, a guard that `postUrl` is on the chosen
  GitHub, and a `securitypolicyviolation` (`form-action`) message; that is how
  the CSP gap was found and reported.
- **01:55, GitHub step through G1's form page (orchestrator decision, option
  a).** Options: (a) a server page that auto-submits the stored manifest under
  its own CSP, (b) widen the SPA's `form-action` to `'self' https://github.com`
  (no GHES). The orchestrator chose (a). The page now navigates
  (`location.assign`) to
  `/api/source-control/github/manifest/form?state=<state>` after the start; the
  in-app form POST and its CSP handling are removed (dead code). Kept: the guard
  that `postUrl` is on the chosen GitHub (the server's page posts there), the
  refused-start messages, the `?error=` messages on return, and the back-forward
  cache reset. Path built locally until it is in `@app/protocol`. Revert:
  `GitHubConnectForm.tsx` and `gitHubManifestFormUrl` in `api.ts` (commit
  `3fea27e9`).
- **01:18, GitLab authorization** goes through `location.assign` only after
  checking `authorizeUrl`'s origin is the connection's base URL; same guard for
  the row's "Authorize on GitLab". Revert: `isOnService` calls.
- **01:20, owner choice as native radio buttons** (fieldset + legend) rather
  than the tab-semantics `SegmentedControl`: it is a form value, and arrow keys
  must not move focus elsewhere.
- **01:22, GitHub address field included** (default github.com): the contract
  supports GitHub Enterprise Server and it costs one field. Revert: drop the
  field; `baseUrl` defaults server-side.
- **01:25, callback message stays until dismissed** (close button replaces the
  URL without the query); a reload shows it again. Alternative: clear the query
  on arrival (a navigation on mount, and the message lost on reload). Revert:
  `FlowMessage`.
- **01:45, no auto-scroll to the highlighted connection**: it pushed the
  (focused) message out of view in the screenshots; the message names the
  connection and the row is highlighted.
- **01:49, the route's search validator returns every key** (`undefined` when
  unknown): TanStack Router lays a route's validated search over its parents'
  raw search, so `?error=bogus` came back as an empty alert. Found by a test;
  fixed in `validateSourceControlSearch`.
- **01:30, sample account `admin: true`**: the target state (the only account is
  the admin); tests for non-admins and old servers override `/api/auth/me`.
- **01:55, smoke test accepts both server states** (before and after G1/G2), and
  uses the footer link only when it exists.

- **02:20–02:35, review round 1 (3 findings on `3fea27e9`, all real, each
  reproduced by a test first).** (1) A check's answer only updates a row still
  listed (`update`); only a registration appends (`add`). (2) While a row's
  GitLab authorization is pending or the browser is leaving, its Check now and
  Authorize are disabled; an action resets only the other's finished error. (3)
  The connect forms' plain requests relay a 401 to the app's login recovery
  (`useLoginRecovery`: a mutation that only rethrows the error, so the mutation
  cache's handler from `createAppQueryClient` clears the cache and opens
  `/login?redirect=…`). Options for (3): duplicate the redirect logic in the
  feature, export it from `router.ts` (app-level change), or put the request in
  a mutation (the secret would sit in the cache). Chose the relay: one handler,
  and the secret never becomes mutation variables. Revert: commits `c4608ba3`,
  `8d7d50cd`.

- **02:45–03:00, review round 2 (2 findings on `8d7d50cd`, both real, each
  reproduced by a test first).** (4) A change the server confirmed (check,
  registration, removal) is applied after cancelling the connection list reads
  in flight, then the list is read again (`applyToList`): an older read
  answering late can no longer undo it. Alternatives: version the list by hand,
  or ignore reads started before a mutation; cancelling and refetching uses the
  query client as designed. To test it, a mock route's `update` now also gets
  the request and current state (additive change to
  `test/fixtures/v2/contracts.ts` and `mock-api.ts`), so the mock remembers
  removals. (5) The GitLab form reports the connection it is authorizing
  (`onAuthorizing`), and that row's Authorize and Check now wait until the
  browser leaves or the form gives up. Revert: commit `a71afcff`.

- **03:05–03:15, review round 3 (1 finding on `a71afcff`, real, reproduced by
  tests first).** (6) A row's Remove was enabled while its GitLab authorization
  (the row's own, or the connect form's handoff) was pending or the browser was
  leaving: a removal would drop the OAuth state the browser was about to use.
  The row now has one `authorizing` state that disables Check now, Authorize and
  Remove. Revert: commit `333cd73e`.

### 2026-12-13 04:47 CET — L6 (#81) phase 2a started

L6 (#81) phase 2a started from /tmp/orch-run/log/batch6b (decisions after the
19:03 marker to 04:44, 18 PRs #70..#91, report-notes additions, ARCHITECTURE
'Planned next' edits: owner's SEC-01 items, Q2 login model, built items removed,
permanent orchestrator session). Phase 2b (batch6c: #92 + final verification)
after G2 merges. Log times of 03:45-04:44 corrected to match GitHub merge times.

### 2026-12-13 04:55 CET — L6 (#81) phase 2a done; Planned next checked

L6 (#81) phase 2a done at a503a52 (126 headings, 18 rows, 12 placeholders). Spot
check of ARCHITECTURE 'Planned next': correct; L6 rightly kept 'Event-triggered
automations' (my brief said #69 built them, but AUTOMATION_RUN_TRIGGERS is only
schedule + manual). Waiting for batch6c.

### 2026-12-13 05:18 CET — Pre-check of the final verification on main be1bf63

Pre-check while G2 (#92) is in review: gate --ui on main be1bf63 (G1 + G3
merged) in trial-wt, a dry run of the final verification; the official one runs
on the final main after #92 and #81.

### 2026-12-13 05:23 CET — #92 (G2) review round 2: three findings

#92 (G2) round 2 (903e1de): 3 P2 (credential deadline on the advisory lock wait,
rotated-before-settlement credential withheld, OAuth grant arriving after
removal revoked); forwarded. Round 3 is the last.

### 2026-12-13 05:36 CET — Pre-check: gate passed on main be1bf63

Pre-check on main be1bf63: GATE PASS e2e=yes ui=yes (install, lint, typecheck,
unit, build, docs, integration 776 s, e2e + browser 232 s). e2e 3x in a row
started on the same tree under /tmp/orch-e2e.lock (one lock held across the
three runs).

### 2026-12-13 05:43 CET — Pre-check: e2e passed three times in a row on be1bf63

Pre-check on main be1bf63: scripts/e2e.sh 3/3 in a row PASS (117 s, 115 s, 118
s; 05:36-05:43). With the gate --ui pass, be1bf63 meets the 'done' checks; the
official verification repeats on the final main after #92 and #81.

### 2026-12-13 05:50 CET — #92 (G2) review round 3: minimal fixes decided

#92 (G2) round 3 (cf06284, last): 2 P2 races (settlement vs an in-flight GitLab
rotation can return an already-rotated token: push fails and retries, no leak;
OAuth refresh vs final cleanup can leave the replacement grant live on GitLab,
unstored). Decision: minimal fixes reusing existing locks (session token lock
for final settlement; connection row lock for cleanup read+revoke and refresh),
one test each; I read the fix, no round 4; fallback if a redesign is needed:
record as known limitations. Findings per round 5 -> 3 -> 2.

### 2026-12-13 06:00 CET — #92 (G2) round-3 fix accepted; trial started

#92 (G2) round-3 fix 5bfe500 read and accepted (my decision after round 3):
push-credential settlement runs under the session token lock (withSessionLock, 5
s deadline; on timeout the token is recorded failed and revoked at once,
transient answer); revokeGrant reads, revokes and deletes the pair under the
connection row FOR UPDATE, the same lock the refresh holds (refresh re-reads
under it and finds no grant after cleanup). Tests added. --e2e trial started in
parallel with the worker's plain gate.

### 2026-12-13 06:12 CET — #92 (G2): a deviation accepted for the grant refresh

#92 (G2) deviation accepted: the refresh path does not refuse a removed row,
because the spec keeps and refreshes the grant for the revocation jobs of the
connection's outstanding sandbox tokens; deleting the pair under the row lock
already prevents any refresh after the final revocation. Worker gate PASS on
5bfe500; my --e2e trial running.

### 2026-12-13 06:19 CET — #92 (G2) merged; official final verification started

#92 (G2) merged at 5bfe500 as 9e05924 (trial --e2e PASS, tree 8a46481 =
merge-tree, CI green, 0 threads). Last code PR of the run. Official final
verification started on main 9e05924: gate --ui, then scripts/e2e.sh 3x in a row
under /tmp/orch-e2e.lock; then L6 phase 2b (batch6c), #81 review and merge, and
a confirming re-run on the final main.
