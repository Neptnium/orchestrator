# Decisions: Unattended run, part 6

[Decision log index](../../DECISIONS.md)

### 2026-12-12 18:52 CET — PR #74 (notification producers): worker decisions

- 2026-12-12 16:20 CET · The PR sync handoff suggested the generic link hook.
  The protocol limits `pr_opened` to product-created PRs, so this uses the
  successful create response in the link transaction. Revert by removing that
  raise from the opening path.
- 2026-12-12 16:20 CET · The prior review port ran in the durable effects job. A
  notification from that job would commit separately from the review result, so
  the review projection now raises it during event ingest and locks the worker
  before the reviewer and run. Revert by moving the raise back to the effects
  job and removing the submission lock.
- 2026-12-12 16:20 CET · An aggregate check state can be failing while another
  check runs, and superseded reads can already have stored that state. Use the
  durable receipt to distinguish repeat observations of a failing head,
  including when a superseded sync has already stored the failing aggregate.
  Revert by removing the raise from the confirmed sync path.
- 2026-12-12 16:20 CET · The worker's permission notification already commits at
  event ingest. The orchestrator prompt looks up that notification and links to
  it.

- 2026-12-12 16:42 CET · The local integration slots were occupied. Opened the
  PR as a draft so GitHub CI could start in parallel, and kept the
  ready-for-review step gated on local e2e. The draft state can be restored if
  the local gate needs another run.
- 2026-12-12 16:44 CET · GitHub reported a conflict with main after the draft
  opened. Rebasing onto runner-gateway commit `d19cc512` required keeping both
  imports in the orchestrator test. The notification patch is otherwise
  unchanged. The previous head was still queued for Postgres, so the complete
  gate with e2e restarted on the rebased head. The previous patch is available
  at `7a8563f1`.

- 2026-12-12 17:12 CET · Rebased on request onto `7f6ed617` (the session history
  budget change). Git applied the patch cleanly. The notification projection
  still runs after a successful event insert, inside the ingest transaction. The
  prior head `81227169` records the original e2e run.

- 2026-12-12 17:31 CET · Review found that the original brief's archive
  exclusion conflicted with the notification protocol. The Orchestrator withdrew
  that exclusion. Removed the archive predicate from the recipient lookup so
  running archived sessions can still raise notifications. The lookup requires
  an existing session. Restoring the predicate would suppress those alerts
  again.

- 2026-12-12 18:20 CET · Review found that archive checks suppressed
  worker-waiting prompts while the sessions were still running. Removed both
  checks so the existing status, capability, and queue rules govern prompts for
  every running session. The regression archives both the worker and
  orchestrator before raising a permission wait.
- 2026-12-12 18:20 CET · Review found a failing aggregate could arrive while
  another check ran. Wait for the complete check set so the sync can queue the
  fix before writing the immutable notification text. Removing the pending-check
  gate would restore the early alert and could consume its receipt before the
  fix prompt.

### 2026-12-12 19:01 CET — PR #73 (session status and activity from event history): worker decisions

- **2026-12-12 16:16 CET**: To record stopping without competing for the
  runner's sequence, considered a new runner start-of-stop event and the
  existing final detach. Reused the final detach and kept the command as the
  durable pending intent. This works unchanged with older runners. Revert by
  restoring the direct stop projection and its prior reconciliation guards.
- **2026-12-12 16:17 CET**: Considered making the fatal diagnostic itself
  terminal. Used the existing detach handshake and a server-written failure
  reason so the current turn's completion and queued prompt cancellations can
  run before the terminal event. Revert by removing fatal-triggered cleanup and
  keeping the old diagnostic behavior. The additive failure reason must stay
  readable once stored.
- **2026-12-12 16:19 CET**: Considered storing a second table of open
  permissions. The live path reconstructs the open set from the current turn's
  committed prefix when needed, and replay tracks the same identities in memory.
  The migration repairs affected rows without altering the log or adding schema.
  Revert by restoring the old type-only transition; the historical repair does
  not rewrite events.
- **2026-12-12 16:31 CET**: GitHub reported a conflict after #64 merged. Rebased
  and kept its sandbox-ended signal for both stop outcomes. The signal still
  causes the gateway to re-read the sandbox state before disconnecting. The
  rebased standalone test commit reproduced all four regressions.
- **2026-12-12 17:14 CET**: GitHub reported a second conflict after #62 merged.
  Kept its terminal history-budget event and sandbox cleanup paths. The ordinary
  and fatal detach paths acquire the session row lock before cleanup so
  ingestion cannot change the terminal outcome while removal is in progress.
  Both migrations remain registered, with each test checking its projection
  after the appropriate migration.
- **2026-12-12 17:50 CET**: Round 1 identified that a deployed temporary `0090`
  would prevent later sequential migrations. Orchestrator assigned F19 `0016`,
  after #75 (`0015`) and before #70 (`0017`) and #69 (`0018`). The filename,
  import and registry key agree. If the merge order changes before deployment,
  coordinate the numbers again. Keep the assigned key after deployment.

- **2026-12-12 17:58 CET**: CI on the merge with #71 timed out waiting for a
  turn after a fatal Setup failure. Rebased and updated that test to model the
  server detach after restart. It still checks that only the first Setup step
  runs, cues are refused and the driver never becomes ready. It now also checks
  that no turn starts and the queued prompt is cancelled. Revert together with
  the F19 fatal-runner queue behavior.

### 2026-12-12 19:04 CET — L6 spawned on Opus after the Claude quota reset

Claude quota reset at 19:00: spawned L6 on Opus: log batch 6 (snapshot
/tmp/orch-run/log/batch6, markers added at 19:03) and the REPORT draft in one
docs PR, phase 2 (batch6b + final verification results) after the last code
merge.

### 2026-12-12 19:05 CET — GitHub Actions stopped starting jobs (billing): merges paused

BLOCKER: GitHub Actions stopped starting jobs at about 19:01 CET ('recent
account payments have failed or your spending limit needs to be increased'), on
main and every branch. main is not branch-protected, so merges are technically
possible, but the run's rule is 'never merge red': merges paused; local gates
and trials continue. Needs the owner (billing) or an explicit owner decision to
accept the local trial (full gate incl. integration + e2e, a superset of the CI
job) as the merge check until billing is fixed. orchestrator-78 (F19) archived
after cleanup.

### 2026-12-12 19:15 CET — Autopilot: a switch for the CI outage

autopilot: CI-outage switch added (atomic replace): while
/tmp/orch-run/ci-outage exists, hosted-CI failures (CI-RED, ci_failed session
status) do not wake the orchestrator; reviews and held/approved events still do.
Marker created; remove it when Actions runs again.

### 2026-12-12 19:16 CET — #76 rebased over #73 and accepted

#76 rebased over #73 at bc5a95b: range-diff vs accepted 9e21e43 shows only
context (no changed lines in its commits); accepted; waits for #70 and #69
(migration order).

### 2026-12-12 19:16 CET — #72 rebased over #73: detach check on the enqueue transaction

#72 rebased over #73 at 5c0046e: range-diff vs approved ac17f9e changes one
hunk: F19's findDetach check now runs on the enqueue transaction (tx) instead of
this.db, so the stopping check and the command insert see the same state.
Accepted; trial --e2e started (local; merge waits for the CI decision).

### 2026-12-12 19:21 CET — #79 review round 2: file extensions from the media type

#79 round 2: required fix = linked attachment files get an extension from
mediaType (Read picks image/PDF handling by extension); per-session inline total
listed as a known limit.

### 2026-12-12 19:28 CET — #70 post-round-3 commits accepted; migrations of #76 and #69 swapped

#70 post-round-3 commits read and accepted: 16dd6ae (detach wait ends when the
session is terminal, gone or moved, so a queued teardown can run) and 94a97c0
(cues honour F19's pending detach and return session_closed). #69 conflicts with
#70 (5 files): migration numbers swapped: #76 -> 0018 (goes right after #70),
#69 -> 0019 (rebases after #70 merges). #70 trial --e2e started in trial-wt2.

### 2026-12-12 19:28 CET — #81 held until phase 2

#81 (L6 draft: log batch 6 + REPORT) held in the autopilot until phase 2 (final
numbers); it gets its review then.

### 2026-12-12 19:30 CET — #80 (SEC-09) review round 1: three findings sent

#80 (SEC-09) round 1: 3 P2 sent (keep one unread needs_input alive while another
request is pending; prune push subscriptions above the cap before fan-out; keep
ci_failed receipts out of the session cascade).

### 2026-12-12 19:41 CET — Owner made the repository public; CI re-run; secret scan

Owner made the repository PUBLIC (19:40) so GitHub Actions runs again (free
minutes for public repositories). This lifts the brief's 'the repo stays
private' rule by the owner's own decision; recorded for the report. Actions:
outage marker removed; failed CI re-run on #72, #70, #69, #76, #79, #80 and
main. Secret scan of every pushed ref moved forward: no
GitHub/Anthropic/OpenAI/AWS/Slack token patterns, no CLAUDE_CODE_OAUTH_TOKEN
value, no .env (other than .env.example), .pem, .key or credential file ever
committed; the only 'PRIVATE KEY' match is the placeholder example in
docs/github.md ('MIIE...'). PR descriptions and review threads are now public
too (no secrets were posted there by rule).

### 2026-12-12 19:41 CET — #76 migration rename read; #76 and #69 rebase after #70

#76 rename to 0018 (d5f9511) read: rename-only. #76 conflicts with #70
(database.ts, server.ts): no stack possible; #76 and #69 both rebase after #70
merges (0018 then 0019).

### 2026-12-12 19:43 CET — #70 trial passed; #70 merges before #72

#70 trial PASS (batch 94a97c0 on 5d2b8a3). #72 conflicts with #70
(docs/protocol.md): #70 merges first (head of the 70 -> 76 -> 69 -> 80 chain),
#72 rebases after it.

### 2026-12-12 19:49 CET — #79 (A1) approved in round 3; stacked trial with #70

#79 (A1) approved round 3 (Opus) at 206f2d5; held; no conflict with #70; stacked
trial --ui 70:94a97c0 79:206f2d5 in trial-wt2 (fake driver touched).

### 2026-12-12 20:00 CET — #80 review round 2: one finding, sent with the rebase

#80 round 2: 1 P2 (auto-approved request raises a fresh alert and push while the
user already read the pending one) sent with the rebase over #70.

### 2026-12-12 20:00 CET — orchestrator-53 (M1) archived

orchestrator-53 (M1, #70 merged 19:57) archived after it confirmed cleanup.

### 2026-12-12 20:02 CET — Stacked trial of #70 and #79 failed; #70 merged on its own trial

Stacked trial 70+79 FAILED (deterministic): #70's environment.int.test.ts route
walker has no parameter values for #79's new
/api/runner/sessions/:sessionId/attachments/:attachmentId route. #70 merged on
its own trial; #79 must rebase onto main and fix the walker, then a new trial.

### 2026-12-12 20:02 CET — #76 rebased over #70 and accepted; trial started

#76 rebased over #70 at c401ee1: read and accepted c401ee1 (F19's findDetach
re-check inside the attachment prompt transaction: 409, no use mark, no command;
red test c73d813 first) and f9b97fc (test helper respects the 10/min login
limit). Trial --e2e started in trial-wt.

### 2026-12-12 20:16 CET — #72 rebased over #70 and accepted; stacked trial with #76

#72 rebased over #70 at 1fb680a: range-diff vs approved 5c0046e: protocol.md
table context plus one adaptation (the new #70 command cue returns
mayBeCancelledOnStop: true, F12's CommandAccepted contract); accepted. Stacked
trial --e2e 76:c401ee1 72:1fb680a in trial-wt2.

### 2026-12-12 20:17 CET — Stacked trial of #76 and #72 failed at typecheck

Stacked trial 76+72 FAILED at typecheck (combination): #76's attachment prompt
path returns { commandId } without F12's required mayBeCancelledOnStop. #76
merges first on its own trial; #72 rebases after it and sets the flag.

### 2026-12-12 20:19 CET — #76 merged; #79 trial started

#76 merged (adc06e1). #79 trial --ui started on the new main (its 3378acc commit
adds the runner attachment route to #70's environment sweep, 2 test lines;
accepted). #72 told to rebase and set mayBeCancelledOnStop on #76's attachment
prompt path.

### 2026-12-12 20:21 CET — Owner: no new Codex workers; new workers on Claude Opus

Owner (20:20): Codex usage near 60% of the day: no new Codex workers; active
Codex workers (orchestrator-55 #69, -79 #72, -84 #79, -83 done) finish; new
workers on Claude (Opus). Remaining Codex reviews kept to the minimum the
cross-review rule requires: #80 round 3 and #81 (both Claude-written).
orchestrator-83 (X13, #78 merged) to be archived.

### 2026-12-12 20:21 CET — orchestrator-83 (X13) archived

orchestrator-83 (X13, #78 merged 18:36) archived; its agent had already exited
without a 'clean' reply: any leftover orch.managed test resource is covered by
the final cleanup.

### 2026-12-12 20:28 CET — orchestrator-82 (S6) archived

orchestrator-82 (S6, #76 merged 20:19) archived; its agent had exited; leftover
orch.managed resources are covered by the final cleanup.

### 2026-12-12 20:36 CET — #79: a cosmetic refactor dropped, the running trial kept

#79: worker prepared e3211c6 (typed ready state / blob-key helpers after #76).
Checked 3378acc: already filters state = ready (coalesce, works with #76's
column) and reads <prefix>/data first; behaviour correct. Kept the running
trial; refactor dropped as cosmetic.

### 2026-12-12 20:37 CET — #79 merged: attachment delivery on main

#79 merged (a618c00): A1 attachment delivery on main.

### 2026-12-12 20:38 CET — #80 after review round 3: two fixes required

#80 after review round 3 (2 P2: migration kept the newest unread alert instead
of the oldest anchor; per-resolution unbounded history scan under the session
lock): both fixes required, no further round, held; I read the diff before the
trial.

### 2026-12-12 20:50 CET — #72 rebased on #76 and accepted; orchestrator-84 archived

#72 at 9917af5 (rebased on adc06e1): new commits 92acb1f (test) and 9917af5
(mayBeCancelledOnStop on #76's attachment prompt path, one line). Accepted;
trial --e2e on main a618c00. orchestrator-84 (A1, #79 merged 20:37) archived
(agent exited).

### 2026-12-12 20:59 CET — #69 rebased over #70, #76 and #79 and accepted

#69 rebased over #70/#76/#79 at ec9756e (migration 0019): range-diff vs accepted
651a3f6: the feature commit now reuses #70's readDriverCatalog and
sessions.create agent resolution instead of its own copies; new tests 7b89cd2
(project settings on automated workers) and ec9756e (#70 environment audit
covers automation/artifact routes). Accepted. Stacked trial --e2e 72:9917af5
69:ec9756e in trial-wt2.

### 2026-12-12 21:00 CET — #80 round-3 fixes accepted

#80 round-3 fixes read and accepted: 108695e (0020 keeps the OLDEST unread
needs_input; red test first) and 6784aea (alerts store request_seq, backfilled
once in 0020; coverage decided with one indexed read and the batch's folded open
requests, no history scan) plus d648dd8 (batch and end-to-end migration tests).
Next: stack 72+69+80 once trial-wt is free.

### 2026-12-12 21:06 CET — #72 merged: known limitation F12 fixed

#72 merged (513a4ad): known limitation F12 fixed. #69 merges next on the 72+69
stacked trial (running).

### 2026-12-12 21:16 CET — #69 merged: backlog O complete

#69 merged (486b31f) on the 72+69 stacked trial: backlog O complete. #80 (last
code PR) asked to rebase.

### 2026-12-12 21:17 CET — Pre-check of the final verification on main 486b31f

Pre-check while #80 rebases: gate --ui on main 486b31f in trial-wt (dry run of
the final verification; the official one runs on the final main).

### 2026-12-12 21:25 CET — orchestrator-55 (O1) and orchestrator-79 (F12) archived

orchestrator-55 (O1, #69) and orchestrator-79 (F12, #72) archived after
confirming cleanup.

### 2026-12-12 21:26 CET — #80 rebased over #69 and accepted; last code trial

#80 rebased over #69 at 03fe880: range-diff vs accepted d648dd8 shows only
rebase context in 5 commits, no changed lines. Accepted; trial --e2e in
trial-wt2 (last code PR).

### 2026-12-12 21:35 CET — Pre-check: gate passed on main 486b31f

Pre-check: GATE PASS on main 486b31f (install, lint, typecheck, unit, build,
docs, integration, e2e + browser steps). Main is green before #80.

### 2026-12-12 21:43 CET — #80 merged as the last code PR; final verification started

#80 merged (bb15c98): last code PR. Final main = bb15c98. Final verification
started: gate --ui in trial-wt; e2e x3 in a row in trial-wt2 (stops at the first
failure); R2 renders refresh spawned on Opus. Only #81 (docs) remains open.

### 2026-12-12 21:43 CET — orchestrator-85 (S7) archived; known orphans for the final cleanup

orchestrator-85 (S7, #80) archived after cleanup. Known orphans for the final
cleanup: orch-test-pg-81749, orch-test-pg-16954 (orch.managed=test). The
orch-e2e-bb52fc32b8fc67a5-* stack and orch-sbx-28878ff7-* belong to the running
final verification.

### 2026-12-12 21:48 CET — SEC-01: owner's decision, accepted risk, and the credential/token pass

- Owner decision (verbatim intent): agent credentials stay in the sandbox for
  now and the agent keeps passwordless sudo. Removing sudo would not hide the
  agent credential from the agent, because the CLI and the commands it runs
  share one user. ACCEPTED RISK, threat model: single owner, manual permission
  mode, same exposure as running the CLI on the owner's machine.
- What changes in this pass: (1) credential delivery: the runner fetches the
  agent credential from the server when it starts the agent, over its
  authenticated connection, and passes it only to the agent process; never in
  the container environment, never on disk, never logged, never inherited by git
  or any other child; behind one small server interface with a single
  fetch-on-demand implementation (server still reads the Claude token from its
  own environment; no credential store, no settings page). (2) runner tokens
  carry scopes (send events, read the agent credential, get git access), each
  route checks its scope; tokens are bound to a sandbox generation stored in
  Postgres; stop/delete/replace invalidates older tokens immediately, even on an
  open connection; this closes F10. (3) tests: no credential in docker inspect,
  child environments, logs or events; old-generation token rejected on every
  route; no credential without the scope.
- Spawned on Claude (Opus, owner asked to save Codex): S8 runner token scopes +
  generation + F10 (orchestrator-88), S9 credential delivery (orchestrator-89).
  Reviews stay cross-model (Codex), as the run's rule requires, because this is
  security code.
- Planned next (ARCHITECTURE.md, by L6, not built in this pass): git access
  through short-lived single-repository tokens issued by the server, repository
  taken from the session, never from the sandbox; a server-side model gateway
  (the sandbox gets a short-lived session token and the server adds the real
  credential; API keys first; for subscription logins, verify in the vendors'
  documentation and terms that it is allowed and works before building it);
  restricted network egress from sandboxes; the gateway and the egress
  restriction are required before any autonomous permission mode on untrusted
  repositories and before multiple users.
- The final verification started at 21:43 on bb15c98 becomes a pre-check; the
  official one runs again after this pass merges.

### 2026-12-12 21:47 CET — Owner: continue with the fixes; QW1 to QW3 spawned

Owner: 'then continue with the rest of the fixes'. Spawned on Opus the
follow-ups that do not overlap S8/S9: QW1 (F19 follow-ups: driver_failed banner,
Stop while a stop is pending, reviewer failureReason with pending detach), QW2
(review checkout --deepen), QW3 (ci_failed key stable across repository rename,
automation_firings pruning). Deferred until S8/S9 merge (same files): attachment
follow-ups (per-session inline budget, no re-download per prompt, DELETE route,
attachments store budget) and the server-side browser frame-rate cap.

### 2026-12-12 21:49 CET — Pre-check: e2e passed three times in a row on bb15c98

Pre-check on bb15c98 (before the SEC-01 pass): scripts/e2e.sh 3/3 in a row PASS
(119 s, 117 s, 118 s; 21:43-21:49). The official repeat runs on the final main
after S8/S9 and the follow-ups merge.

### 2026-12-12 22:01 CET — Pre-check: full gate passed on bb15c98

Pre-check on bb15c98: GATE PASS e2e=yes ui=yes (full gate incl. integration, e2e
and browser smoke test). Together with e2e 3/3 in a row, bb15c98 meets the
'done' checks; the official verification is repeated on the final main after the
SEC-01 pass and follow-ups.

### 2026-12-12 22:12 CET — Owner: permanent orchestrator session, GitHub and GitLab, run continues overnight

Owner (22:10): (a) the product's orchestrator is a permanent session linked to a
project, one per person, clearable to start a fresh chat. Today's protocol: one
live, non-archived orchestrator session per project and user, an ordinary
session otherwise, no permanent identity, no 'clear'. Recorded; NOT implemented
tonight: the owner will send a change list, and this depends on choices (workers
across a clear, history kept, board display). (b) Git integration: GitHub and
GitLab; GitHub one-click 'like Dokploy'. Research (sources in the G0 brief):
GitHub App Manifest flow (post manifest, redirect with code, POST
/app-manifests/{code}/conversions within 1 h, store app id/PEM/webhook secret,
then install); GitLab: OAuth application (id + secret, scopes api read_user
read_repository, callback), gitlab.com and self-managed. Plan: G0 protocol +
docs first (spawned on Opus), then G1 server GitHub manifest, G2 server GitLab
provider, G3 web, in parallel. (c) The owner sleeps; the run continues
overnight. Cross-reviews stay on Codex; if Codex hits its limit, reviews switch
to Opus and that is recorded.

### 2026-12-12 22:14 CET — Owner: a source control provider interface

Owner (22:15): use a source control provider interface, not only git, so other
providers or VCS can be added later. Sent to G0 (orchestrator-94) at its start:
generic provider kinds with an explicit vcs attribute (git today) and declared
capabilities; GitHostProvider becomes the git-based shape; runner workspace
operations named per VCS, git-only for now.

### 2026-12-12 22:16 CET — Renders gallery refreshed (R2)

Renders gallery refreshed in place
(artifacts/orchestrator-1/renders/index.html): 27 screens on main bb15c98 by R2
(orchestrator-87, read-only, own stack orch-r2shots on port 18291, fully
removed): the 15 morning screens, 5 settings tabs, live browser, orchestrator
chat and home, Automations and Artifacts (no mockup). Morning version kept in
/tmp/orch-run/renders-old. R2 archived.

### 2026-12-12 22:22 CET — Owner: agent accounts page (Q2) like Claude's login; Anthropic's terms checked

Owner (22:25): the future agent accounts page (Q2) must work like the
Orchestrator app's Claude login: either paste a token, or sign in with Claude
through Claude's real login page. Research (official pages, fetched live):
code.claude.com/docs/en/legal-and-compliance.md: third-party developers may not
offer Claude.ai login in their own applications, may not route requests through
Free/Pro/Max/Ultra credentials on behalf of users, and may not collect, store or
intermediate Claude.ai credentials or session tokens (sign-in must complete
through Anthropic's own flow); allowed: an end user signing in to the UNMODIFIED
Claude Code binary with their own subscription, including where a platform hosts
Claude Code (platforms need the Commercial Terms, must not remove built-in auth
methods, and each end user uses their own credential); customer-provisioned API
keys and Bedrock/Vertex/Foundry credentials are allowed.
code.claude.com/docs/en/authentication.md: /login opens Anthropic's browser flow
with a paste-a-code fallback; claude setup-token runs the same flow and prints a
one-year token for CLAUDE_CODE_OAUTH_TOKEN. Q2 requirements recorded: (1) 'Sign
in with Claude' = drive the unmodified CLI's own login in a per-user credential
volume, show Anthropic's page, relay the code, never read the resulting
credentials; (2) 'Paste a token or key' = Anthropic API key (allowed) or the
user's own setup-token (acceptable for a single self-hosting owner, a grey area
with several users). Not built in this pass (owner's SEC-01 message excludes a
credential store and settings page); in the REPORT as the next step.

### 2026-12-12 22:30 CET — #85 (S9) review round 1: the credential encrypted per request

#85 (S9) round 1: decided (1) per-request end-to-end encryption of the
credential (runner ephemeral X25519 + HKDF-SHA256 + AES-256-GCM, node:crypto)
against passive observers on the sandbox network; the rest of the runner channel
stays clear text on the internal network (TLS for it to Planned next); pre-#60
sandboxes must be recreated after upgrade (docs); (2) fetch and register the
credential for redaction before Setup runs.

### 2026-12-12 22:35 CET — #84 (QW2) merged

#84 (QW2) merged (f778835). R1 follow-up 'first fetch could ask for main too'
noted in #84 for later.

### 2026-12-12 22:35 CET — orchestrator-91 (QW2) archived

orchestrator-91 (QW2, #84) archived after cleanup.

### 2026-12-12 22:38 CET — #86 (S8): migration 0021 and the status of F10

#86 (S8): final migration 0021-runner-token-scopes. F10 status per S8:
old-generation tokens refused everywhere; two live connections of the SAME
generation on different server instances remain (F10 line rewritten
accordingly). Per-frame generation read cost under heavy load not measured.

### 2026-12-12 22:53 CET — #82 (QW1) review round 2: a review run fails only on a definitive event

#82 (QW1) round 2: part 3 decided: a review run is finalized as failed only on a
definitive event (reviewer detached, forced stop, sandbox ended, after ingestion
drained or fenced); the pending detach only sets the reason.

### 2026-12-12 23:07 CET — #83 (QW3) merged

#83 (QW3) merged (78f2ff5).

### 2026-12-12 23:10 CET — #87 (G0) review round 1: GitLab push only under provider-enforced confinement

#87 (G0) round 1: 4 findings; P1 decided: GitLab push only under a verified
provider-enforced confinement to the session repository (otherwise push
unavailable on that connection, with a status reason); plus token revocation at
expiry, per-repository App choice, GitLab checks from the MR head pipeline.

### 2026-12-12 23:13 CET — #85 (S9) review round 2 decisions

#85 (S9) round 2 decided: (1) refuse credential delivery while a running sandbox
lacks the capability-drop label (new containers labelled at creation), upgrade
notes stop legacy sandboxes BEFORE the upgraded server starts; (2) refuse
issuance once a detach is queued; (3) runner capability agent_credential.fetch
required for claude-code sessions, clear rebuild error, agents image rebuild as
an upgrade prerequisite.

### 2026-12-12 23:14 CET — #85: a per-sandbox key pair replaces the label guard

#85 decision (1) of round 2 changed: per-sandbox key pair created at
provisioning (private key delivered like the runner token, public key stored,
migration 0022-agent-credential-keys), credential sealed to it; resists an
active MITM, so the label guard is not needed. Decisions (2) and (3) unchanged.

### 2026-12-12 23:17 CET — orchestrator-92 (QW3) archived

orchestrator-92 (QW3, #83) archived after cleanup.

### 2026-12-12 23:29 CET — #86 (S8) after review round 3: ingest lock fix required

#86 (S8) after review round 3 (1 P2: ingest locks a named session by id alone
before the ownership check): fix required (id AND sandbox_id before FOR UPDATE),
no further round, held; I read the diff before the trial.

### 2026-12-12 23:38 CET — #82 (QW1) merged

#82 (QW1) merged (d27e4fe).

### 2026-12-12 23:38 CET — orchestrator-90 (QW1) archived

orchestrator-90 (QW1, #82) archived after cleanup.

### 2026-12-12 23:41 CET — #85 (S9) after review round 3: two fixes required

#85 (S9) after review round 3 (2 P2: stale-image refusal killed legacy
containers whose attach is replayed; docs overclaimed protection against active
peers): both fixes required, no further round, held; then rebase on S8 + scope
check, read by me.

### 2026-12-12 23:41 CET — #85 CI red: the redaction test races a state-file rename

#85 CI red on db00d95: S9's new redaction test scans the runner dir while
state.json.tmp is renamed (ENOENT); test helper fix added to the round-3 push.

### 2026-12-12 23:49 CET — #86 (S8) round-3 fix accepted; trial started

#86 (S8) round-3 fix read and accepted: 2dbfaa6 (ingest locks only a session of
the sender's sandbox: id AND sandbox_id before FOR UPDATE) + be6b70e (forced
stop test). Trial --e2e started. After it merges, #85 and #87 rebase (expected).

### 2026-12-13 00:06 CET — #85 (S9) round-3 fixes accepted

#85 (S9) round-3 fixes e293f40 read and accepted: stale-image refusal only for
sandboxes provisioned with a credential key (older containers keep their
environment delivery); filesContaining skips files that vanish (ENOENT) during
the scan; docs scope the seal to the credential response and require draining
legacy sandboxes before the upgraded server serves that network. Next: rebase on
#86 + agent_credential scope check, read by me, then trial.

### 2026-12-13 00:07 CET — #86 (S8) merged

#86 (S8) merged (b3fae84). S9 asked to rebase and add the agent_credential scope
check (+ tests); G0 to rebase (index.ts).

### 2026-12-13 00:14 CET — B1 spawned for two issues the renders showed

Spawned B1 (Opus) to investigate the two issues R2 saw: orchestrator home pill
shows Codex instead of the project's orchestrator agent; Approve-for-me cancels
the fake orchestrator's create_worker at once. Attachment follow-ups and the
browser frame cap wait for S9 (#85) to merge (runner drivers and gateway).

### 2026-12-13 00:17 CET — orchestrator-88 (S8) archived

orchestrator-88 (S8, #86) archived after cleanup.

### 2026-12-13 00:28 CET — #85 (S9) rebased on #86 with the scope check; trial started

#85 (S9) rebased on #86 at 07dc716: commits squashed into ebea6e3 (content equal
to the accepted e293f40 except rebase context in the server README table) +
07dc716 (agent_credential scope via SandboxesService.authorizeRunner,
token_superseded and insufficient_scope refusals, tests). Accepted; trial --e2e
started.

### 2026-12-13 00:28 CET — #87 (G0) after review round 3: two fixes required

#87 (G0) after review round 3 (2 P2: repository-wide push refusal cache must not
include token-specific failures; ambiguous GitLab 404 on revocation must stay
pending): both fixes required, no further round, held; I read the diff before
the trial.

### 2026-12-13 00:31 CET — #85 hosted CI red on the real-Chromium cold start

#85 hosted CI red on 07dc716: apps/runner/test/browser-real.test.ts
real-Chromium cold start took 36 s on the hosted runner (then dependent browser
cases failed); S9 does not touch the browser; failed job re-run once. Same
cold-start fragility #63 worked around (fixture 22 s budget): candidate for a
deflake if it recurs on main.

### 2026-12-13 00:48 CET — #87 (G0) round-3 fixes accepted

#87 (G0) round-3 fixes read and accepted: f3289a4 (only repository-wide push
refusals cached: forbidden/not_found; validation is per request) and 94c25b8 (a
sandbox token revocation settles only when GitLab confirms the token absent or
inactive; ambiguous 404 stays pending). Tests in source-control.test.ts.

### 2026-12-13 00:51 CET — #85 (S9) merged: SEC-01 pass complete

#85 (S9) merged (09bb0fe): SEC-01 pass complete (S8 #86 + S9 #85). G0 asked to
rebase. Next: deferred follow-ups (attachments, browser frame cap) can start
now.

### 2026-12-13 00:52 CET — orchestrator-89 (S9) archived; QW4 and QW5 spawned

orchestrator-89 (S9) archived after cleanup. Spawned the deferred follow-ups on
Opus: QW4 (attachments: per-session inline budget in the Claude driver, reuse
verified downloads, atomic staging, DELETE /api/attachments/:id) and QW5
(server-side frame and byte rate cap per live browser stream).

### 2026-12-13 00:57 CET — #88 (B1) review round 1: the home sends only changed fields

#88 (B1) round 1: decided that the orchestrator home sends only user-changed
fields in EnsureOrchestratorRequest; the server resolves the rest from project
settings at creation (no stale approval mode, no second SSE).

### 2026-12-13 01:08 CET — #87 (G0) rebased over #85 and accepted

#87 (G0) rebased over #85 at 2b057b1: range-diff vs accepted 94c25b8 changes
only the index.ts header comment. Accepted; trial --e2e started.

### 2026-12-13 01:15 CET — #88 (B1): the project stream instead of changed fields, accepted

#88 (B1): the worker fixed the stale approval mode by having the orchestrator
home follow the project stream (the reviewer's suggestion) instead of my 'send
only changed fields'; the chat route still keeps one connection. Accepted as
meeting the requirement; round 2 review will check it.

### 2026-12-13 01:17 CET — #88 (B1) approved in round 2; stacked trial with #87

#88 (B1) approved round 2 at 4da057d; held; stacked trial --ui 87:2b057b1
88:4da057d in trial-wt2, in parallel with #87's own --e2e trial in trial-wt.

### 2026-12-13 01:26 CET — #87 (G0) merged; G1, G2 and G3 spawned

#87 (G0) merged (b9de46a). Spawned G1 (GitHub manifest server), G2 (GitLab
server), G3 (web admin page) on Opus.

### 2026-12-13 01:27 CET — orchestrator-94 (G0) archived

orchestrator-94 (G0, #87) archived after cleanup.

### 2026-12-13 01:28 CET — #88: a commit pushed after approval read and accepted

#88: the worker pushed ecf032f after approval (my original decision:
EnsureOrchestratorRequest carries only user-changed fields; project stream
removed). Read and accepted in place of the approved 4da057d; stale stacked
trial stopped; new trial --ui on ecf032f.

### 2026-12-13 01:32 CET — GitHub manifest form served by the server under its own CSP

Contract gap (found by G3): the SPA CSP form-action 'self' blocks posting the
GitHub manifest from the page. Decided option (a): G1 serves GET
/api/source-control/github/manifest/form?state=... that auto-submits the stored
manifest under its own CSP (form-action = the connection's GitHub base URL,
nonce'd script, default-src 'none'); G3 navigates there; docs updated by G1.
Works for GHES; the app's CSP stays strict elsewhere.

### 2026-12-13 01:45 CET — #89 (QW5) approved in round 2; stacked trial with #88

#89 (QW5) approved round 2 at e582d73; held; stacked trial --ui 88:ecf032f
89:e582d73 in trial-wt2 (parallel with #88's own --ui trial in trial-wt).

### 2026-12-13 01:48 CET — #88 (B1) merged; G1 merges before G2

#88 (B1) merged (94debfa). G1 shares its foundation commit (store, sealed
secrets, registry) with G2, which cherry-picks it: G1 should merge first.

### 2026-12-13 01:54 CET — orchestrator-95 (B1) archived; #90 (QW4) approved

orchestrator-95 (B1, #88) archived (nothing left running). #90 (QW4) approved
round 2 at fe704c4; held.

### 2026-12-13 01:54 CET — Stacked trial of #89 and #90

Stacked trial --ui 89:e582d73 90:fe704c4 in trial-wt (on main 94debfa), in
parallel with the 88+89 stack in trial-wt2 (which still validates #89 since #88
is merged).

### 2026-12-13 01:57 CET — #91 (G3) held until it uses the form route

#91 (G3) opened still posting the manifest from the SPA; decision (a) resent;
held in the autopilot until it navigates to G1's form route (no review on the
old approach).

### 2026-12-13 01:58 CET — #91 (G3) released for review

#91 (G3) already navigates to G1's form route at 3fea27e: released from hold for
review; merges after G1.

### 2026-12-13 02:05 CET — #89 (QW5) merged

#89 (QW5) merged (f27596b). #90 merges on the 89+90 stacked trial (running).

### 2026-12-13 02:06 CET — orchestrator-97 (QW5) archived

orchestrator-97 (QW5, #89) archived after cleanup.

### 2026-12-13 02:07 CET — Recurring real-Chromium cold-start timeout on hosted CI; X14 spawned

browser-real.test.ts cold-start timeout on hosted CI again (#91 at 02:00, after
#85 at 00:30): recurring, would also hit main's CI. #91's failed job re-run;
spawned X14 (Opus) to make the real-Chromium tests reliable on slow hosted
runners without weakening them or changing product timeouts.

### 2026-12-13 02:14 CET — #90 (QW4) merged: all follow-up fixes merged

#90 (QW4) merged (64e949a): all follow-up fixes merged (QW1-QW5).

### 2026-12-13 02:20 CET — orchestrator-96 (QW4) archived

orchestrator-96 (QW4, #90) archived (nothing left running).

### 2026-12-13 02:28 CET — #92 (G2) gate failure in agent-credential.test.ts; one retry allowed

#92 (G2) opened; its gate failed in S9's
apps/runner/test/agent-credential.test.ts (cue started timeout, 11 s) though G2
is server-only: 8+8 check and one retry allowed; watch this test as a possible
new flake (candidate for X14-style deflake if it recurs).

### 2026-12-13 02:34 CET — agent-credential.test.ts added to X14's scope

S9's agent-credential.test.ts 'hands it to the agent at every start...' failed
twice under gate load (G2) with an 11 s cue wait, passes 8/8 alone and in the
full suite: added to X14's scope (runner test reliability).

### 2026-12-13 02:39 CET — #92 (G2) held until G1 (#94) merges

#92 (G2) held in the autopilot until G1 (#94) merges and G2 rebases (it carries
G1's foundation commits; reviewing now would duplicate G1's review). G1 opened
#94, X14 opened #93.

### 2026-12-13 02:53 CET — Migration numbers for G1 and G2

Migration numbers: G1 (#94) 0023-source-control-connections,
0024-source-control-github-manifests; G2 (#92) from 0025 after its rebase.

### 2026-12-13 02:58 CET — #92 (G2) ready but held until #94 merges

#92 (G2) ready at a39a55e (gate e2e PASS) but held until #94 merges; then rebase
(drop G1's commits), 0025-gitlab, plain gate, review. Verdict on the OAuth/PAT
risk recorded for the report.

### 2026-12-13 02:58 CET — Another real-Chromium flake (missing-host DNS) added to X14

Another hosted-CI flake in browser-real.test.ts (missing-host DNS slower than
the 3 s page timeout), seen on #91: added to X14 (#93).

### 2026-12-13 03:03 CET — #91 (G3) after review round 3: fix required

#91 (G3) after review round 3 (1 P2: Remove enabled during the same connection's
GitLab authorization): fix required, no further round, held; I read the diff;
merges after G1.

### 2026-12-13 03:06 CET — #91 (G3) round-3 fix accepted

#91 (G3) round-3 fix 333cd73 read and accepted (one 'authorizing' flag disables
Authorize, Check now and Remove while the row's or the form's GitLab
authorization is pending or the browser is leaving; test added). Merges after G1
(#94).

### 2026-12-13 03:28 CET — #93 (X14) approved in round 2; the credential test split off

#93 (X14) approved at e155dd2 (round 2; browser-real cold start + missing-host
DNS deadline). The agent-credential.test.ts cue-wait deflake is not in it: split
into a separate X14b PR from the same worker so the approved head does not move;
#93 trial (plain gate, tests + CI only) started.

### 2026-12-13 03:45 CET — #93 (X14): a commit pushed after approval read and accepted

#93 (X14): the worker pushed d3132e3 after approval (it was mid-turn when told
not to): agent-credential restart cue resent on 'Session is not ready' and
matched by command id, 60 s loaded-machine waits; CI-only 20 s navigation
deadline for the missing-host DNS check; afterAll guards. Read and accepted in
place of e155dd2 (tests only, checks not weakened); X14b dropped. The e155dd2
trial (PASS) is superseded: re-trial on d3132e3, merge after hosted CI on it is
green (only CI exercises the slow-start path).

### 2026-12-13 03:52 CET — #94 (G1) review round 3: legacy rows fixed in its own migration

#94 (G1) round 3 (088de70, last): one P2, legacy 'unsupported' rows with
next_sync_at NULL (written by the previous release on a cross-host match) never
reach the new backoff. Decision: valid; fix as a one-time UPDATE in G1's own
unmerged migration making those rows due now, with a migration test; I read the
fix myself (no round 4), then --e2e trial and merge, then G3 (#91), then G2
(#92) rebase.

### 2026-12-13 03:58 CET — #93 (X14) merged

#93 (X14) merged at d3132e3 as d87cd3d (trial PASS tree e358951 = merge-tree,
hosted CI green incl. the slow-start path, 0 threads).

### 2026-12-13 04:03 CET — #94 (G1) round-3 fix accepted; trial started

#94 (G1) round-3 fix 1a71e5e (28d106c + 1a71e5e) read and accepted (my decision
after round 3): migration 0023 makes legacy 'unsupported' rows with the exact
previous-release message and next_sync_at NULL due once; wakeUnserved and its
UPDATE also match next_sync_at IS NULL; migration test + int test added. Message
string verified equal to main's. --e2e trial started in parallel with the
worker's plain gate.

### 2026-12-13 04:06 CET — #92 (G2): rebase plan onto G1's frozen head

#92 (G2): told to rebase locally onto G1's frozen head 1a71e5e now (own commits
only, migration 0025-gitlab, plain gate), push only after G1's squash-merge via
'rebase --onto origin/main 1a71e5e'. Stacked trial main + #94 + #91 (--ui)
started in trial-wt2 in parallel with #94's --e2e trial (load 1.9).

### 2026-12-13 04:18 CET — #94 (G1) merged

#94 (G1) merged at 1a71e5e as d04b59a (trial --e2e PASS, tree 3f3dbce =
merge-tree, CI green, 0 threads). Next: G3 (#91) from the stacked trial, G2
(#92) push after 'rebase --onto origin/main 1a71e5e'.

### 2026-12-13 04:22 CET — #91 (G3) merged

#91 (G3) merged at 333cd73 as be1bf63 (stacked trial --ui PASS, tree 4d35f25 =
merge-tree onto d04b59a, CI green, 0 threads).

### 2026-12-13 04:31 CET — #92 (G2) rebased onto main and released for review

#92 (G2) rebased with 'rebase --onto origin/main 1a71e5e' onto d04b59a at
a6ded15 (13 G2 commits, migration 0025-gitlab, plain gate PASS); new since
710364b: recordIssued inside G1's settle transaction (FOR SHARE), token issued
during connection removal revoked at once. Unheld for its Codex review (round
1).

### 2026-12-13 04:40 CET — #92 (G2) review round 1: one P1 and four P2 findings

#92 (G2) review round 1 (Codex, a6ded15): 1 P1 (DB pool exhaustion in OAuth
token lookup) + 4 P2 (rotation lock, session recheck at settle, cross-instance
rotation scope, failed bot-token cleanup retry); forwarded with the thread file.

### 2026-12-12 19:57 CET — PR #70 (project settings on the server, M1): worker decisions

1. **2026-12-12 10:20 CET: where a session's scripts are frozen.** Context:
   scripts are sent "frozen at session creation", only to runners with
   `scripts`, and the stop needs the cleanup's limits. Options: a
   `sessions.scripts` column; the stored `session.attach` command (kept until
   the session is deleted). Choice: the stored attach command; the gateway
   removes `scripts` from the frame for a runner without the capability, and
   `cleanupAllowanceMs` reads it back. Reason: one frozen copy, no schema change
   to the shared `sessions` table. Revert: add a column and read it in
   `cleanupAllowanceMs`.
2. **2026-12-12 10:25 CET: a runner that lacks `scripts` or `environment` for a
   session that needs them.** Options: leave the attach undelivered (the session
   stays `provisioning` forever); attach without them (the agent starts without
   its setup or variables, which the protocol forbids); fail it. Choice: fail
   the sandbox and its session with `session.failed` (`provision_failed`,
   message naming the capability) and remove the container, as a provisioning
   failure does. Reason: visible and final, and a new sandbox always runs a
   capable runner. Revert: `attachRefusal` returns null and the gateway sends
   the attach.
3. **2026-12-12 10:25 CET: Cleanup-only projects on a runner without
   `scripts`.** The protocol only forbids attaching a session with Setup steps.
   Choice: attach without `scripts` (the cleanup does not run, and the stop does
   not wait for it). Revert: refuse in `attachRefusal` when `cleanup` is not
   empty.
4. **2026-12-12 10:30 CET: the longer stop.** The detach deadline grows by
   `cleanupTimeLimitMs` only when the runner announced `scripts`; the
   `sandbox.stop` job gets `300 s + the cleanup` as its expiry so its claim does
   not expire while it waits. Revert: drop the two additions.
5. **2026-12-12 10:35 CET: the key and the scheme.** `ORCH_ENVIRONMENT_KEY`
   (base64 of 32 bytes), HKDF-derived AES-256-GCM key, random nonce, project and
   name as AAD, key id stored; rotation with `ORCH_ENVIRONMENT_PREVIOUS_KEYS`
   and a re-seal at start. Options considered: the key used directly; a
   passphrase with a KDF; no rotation support. Reason: authenticated encryption
   with row binding, a key that can be replaced without losing data, and no slow
   KDF on a random key. Revert: values must be re-entered after any scheme
   change (the envelope has a version byte for a future one).
6. **2026-12-12 10:35 CET: no key configured.** Options: refuse to start; refuse
   every environment route; refuse only non-empty values. Choice: the server
   starts and works; non-empty values get a plain 409 naming the variable; empty
   variables, lists and deletes work. Reason: an installation without the
   feature keeps running (as without a GitHub App). Revert: refuse in
   `config.ts`.
7. **2026-12-12 10:40 CET: how long values stay registered for redaction.**
   Options: permanent; expiring. Choice: permanent for the life of the process,
   registered after the ownership and limit checks and before the write. Reason:
   a running session keeps the values it started with, even after a replacement;
   registering only accepted values keeps a refused request from adding strings
   to the shared redactor. Revert: `addExpiring` with a retention.
8. **2026-12-12 10:40 CET: the runner route and `stopping` sessions.** Only a
   terminal session answers `session_closed`; a `stopping` one still gets its
   values (a runner restarted during the cleanup needs them). Revert: treat
   `stopping` as closed.
9. **2026-12-12 10:45 CET: malformed JSON bodies.** Express answered them with
   the `JSON.parse` message (which quotes part of the body) and logged it.
   Choice: a fixed message per status for every route, and a 2 MB limit on the
   environment routes (a 32 KiB value escaped in JSON, or a whole import, passes
   Express's 100 KB default). Revert: `server.ts` uses `express.json()` again.
10. **2026-12-12 10:50 CET: a prompt cue's source.** The brief says "with its
    source"; the protocol says "no source: the prompt path, unchanged". Choice:
    the protocol (it shows as the user's message). Revert: add a `source` once
    the protocol defines a cue source.
11. **2026-12-12 10:50 CET: cue refusals.** Order: `session_closed` (both
    kinds), then for a command cue `session_not_ready` (status `provisioning`),
    `unsupported`, `script_running`. A `session.run_script` sent but not yet
    started counts as running (the check holds the session row lock). The stop
    route answers plain 409s. Revert: reorder in `CuesService.run`.
12. **2026-12-12 10:55 CET: "auto" default branch.** Read the remote before the
    creation transaction (no lock held during the HTTPS request), only for
    workers; an unreachable remote keeps the branch;
    `PATCH { defaultBranchAuto: true }` reads it at once. Existing projects keep
    `false`. Revert: drop `refreshDefaultBranch`.
13. **2026-12-12 10:55 CET: what a project session writes.** The resolved model
    and effort when not null, and the approval mode always (a project role names
    one); a session without project writes what it chose, exactly as before.
    Revert: `sessionAgentFields`.
14. **2026-12-12 10:55 CET: roles that get the scripts.** Every session of a
    project (the protocol and the mockup do not restrict by role). Revert:
    filter by role in `prepareSession`.
15. **2026-12-12 11:00 CET: no e2e step.** The brief adds one only if the fake
    driver can show it without the runner side; it cannot (no runner runs
    scripts or fetches the environment). The e2e is unchanged; the server side
    is covered by the integration tests with the scripted runner. Revert: n/a.
16. **2026-12-12 11:00 CET: variable names.** Case-sensitive (POSIX), listed in
    byte order (`collate "C"`), reserved names compared without case (protocol).
    Revert: n/a.

17. **Session creation after #61 (2026-12-12 15:05 CET).** Orchestrator tools
    and reviews now use transaction-aware session creation. I considered
    resolving defaults in each caller and sharing resolution under the project
    lock. I chose shared resolution so one agent determines persistence and
    provisioning. The worker checks the resolved driver and image before
    provisioning. A review locks the settings used in its run record. To revert,
    restore the previous agent choices at the call sites.
18. **Runner references after #61 (2026-12-12 15:05 CET).** #61 added guards
    ahead of the upload endpoints. I considered validating references from their
    key shape and retaining the guard until an upload record exists. I kept the
    guard and used the existing server-owned write path for long inline script
    output. The write path ties each blob to its session. To revert, remove the
    script-output handling.
19. **Runner environment authentication (2026-12-12 15:05 CET).** Runner
    authentication on main binds the token to the sandbox's network address. I
    considered retaining the endpoint's original token check and using the
    shared authenticator with the direct TCP peer. I chose the shared
    authenticator so both HTTP credential endpoints use the same sandbox
    boundary. The project environment feature and its endpoint can be reverted
    together.

20. **Rebase after #49 (2026-12-12 15:43 CET).** Pull-request synchronization
    and project settings add entries to the same server and database
    registration lists. I combined the lists so both sets of routes, tables, and
    migrations load together. The protocol docs retain the newly active
    pull-request and activity routes. Reverting the M1 commit restores those
    lists to the state on main.

21. **Acknowledged cue commands (2026-12-12 16:07 CET).** The acknowledgement
    can arrive ahead of the start event. Reserving the slot through
    acknowledgement uses the existing command and event state. Releasing it at
    acknowledgement reproduced a second accepted cue. Reverting the review fix
    restores the pending-only reservation.
22. **Project PATCH body size (2026-12-12 16:07 CET).** The Express default
    rejected legal settings payloads. I considered a separate settings bound and
    reusing the environment route limit. I chose the shared 2 MiB parser for the
    project PATCH because both full script lists fit even with JSON escaping.
    Reverting the change restores the default limit.
23. **Stop concurrency (2026-12-12 16:07 CET).** The single stop worker
    serialized unrelated cleanup waits. I considered one worker per sandbox slot
    and a bounded pool. I chose up to five workers per server, limited by its
    configured sandbox capacity, to bound queue polling. Each stop still takes
    the existing sandbox lock for lifecycle changes. Reverting the first-round
    fix restores one worker. Decision 24 supersedes the five-worker cap.

24. **Stop capacity (2026-12-12 16:39 CET).** The five-worker cap could still
    delay a detached sandbox at larger deployment limits. I considered
    finalizing detached sessions outside the wait and matching the worker pool
    to the configured active sandbox count. I used the configured count to
    retain the existing stop-job lifecycle and per-sandbox lock. Reverting the
    round-two change restores the five-worker cap.
25. **Environment registration (2026-12-12 16:39 CET).** Both write routes
    registered values before rejecting a missing key. I considered validating
    the key at both entry points and registering after the shared validation. I
    moved registration into the shared write path after the key check and before
    sealing. Reverting the change restores registration in each caller.

26. **History budget and runner closure (2026-12-12 17:15 CET).** The new base
    rejects over-budget events and closes a runner socket when its sandbox
    stops. I extended rejected-output cleanup to script blobs through the
    existing output predicate. The regression test reproduced the orphaned blob
    before the fix. The forced-stop test now leaves the runner silent and checks
    the same terminal status and history marker. The tool-result cases still
    exercise the base behavior. Reverting the M1 change removes the
    script-output case.

27. **Terminal sessions during cleanup (2026-12-12 18:05 CET).** History
    ingestion can fail a stopping session and queue terminal teardown. I
    considered a separate event signal and checking status alongside the detach
    marker. A single query checks both in each poll and releases the worker once
    the session leaves stopping. The failure job then releases the sandbox under
    its existing lock. Reverting the fix restores the detach-only wait.

28. **The orchestrator integration fixture (2026-12-12 18:32 CET).** The suite's
    1,000-slot override also starts 1,000 stop-queue workers. The standard
    100-slot test configuration runs out of slots because the suite retains
    sessions between cases. I chose 200 slots to cover the suite and reduce idle
    database polling. Restoring the override brings back the old fixture. The
    six-slot and single-slot regression tests keep their explicit limits.

29. **Browser and catalog rebase (2026-12-12 18:35 CET).** Main already shipped
    `0015-model-catalog-per-user`. The settings migration was moved after it so
    databases migrated on main could apply it in order. I kept browser
    registration and reused one per-user catalog lookup for the drivers endpoint
    and project PATCH. The regression test reproduces another owner's catalog
    incorrectly causing a 422 before the scope check. Reverting the M1 commits
    restores the registrations and migration list on main.

30. **Settings migration order (2026-12-12 19:01 CET).** F19 owns
    `0016-f19-session-projection`. The settings migration moves to
    `0017-settings` so Kysely can apply it next on existing databases. Reverting
    the numbering requires choosing a later available migration number if the
    target database has already applied F19.

31. **F19 stop and status projection (2026-12-12 19:25 CET).** A detach command
    can be queued before the projected status is `stopping`. I kept F19's
    durable stop and fatal-driver handling and moved the settings cleanup
    allowance into the shared command path. One poll reads the detach marker and
    terminal status together, so a failed session releases its stop worker
    without shortening a live session's cleanup. Cue routes use the same
    pending-detach check. Reverting the F19 adaptations would restore the older
    status-based cue check and remove the shared cleanup allowance.

### 2026-12-12 20:19 CET — PR #76 (attachment quota and retention, SEC-08): worker decisions

All on 2026-12-12, Europe/Paris.

1. **17:20, revised 17:55, what the quota counts.**
   - Context: the quota must bound what one user can hold. At 17:20 it counted
     every held row, with used ones expiring after 7 days. At 17:55 the
     orchestrator made that expiry opt-in (decision 8).
   - Options: keep counting every held row; count only uploads no prompt has
     used yet.
   - Choice: only unused uploads (`referenced_at is null`).
   - Reason: with used attachments kept forever, counting them makes 200 files a
     lifetime cap with no way out (there is no delete route). The cost: storage
     through prompts is bounded only by the opt-in TTL (see part 3, "What is
     left").
   - Revert: remove `.where('referenced_at', 'is', null)` in `assertQuota`, but
     only together with a used-attachment expiry.
2. **17:20, error for a full quota.**
   - Context: the protocol has no attachment upload codes, and
     `packages/protocol` is out of scope.
   - Options: 413; 429; a bare 409; 409 with the artifact upload's
     `limit_reached` body.
   - Choice: 409 `limit_reached`, typed as `ArtifactUploadError`.
   - Reason: it is the protocol's existing final "limit reached" code and
     status, and the web app shows its message.
   - Revert: change `quotaError` in the controller.
3. **17:20, superseded 17:55, retention of used attachments (not in the
   brief).** At 17:20: `ORCH_ATTACHMENT_REFERENCED_TTL_HOURS`, default 7 days
   after the last use. Superseded by decision 8: off by default.
4. **17:20, how blobs are deleted.**
   - Context: rows go away through the sweep, retention, a failed upload and the
     user cascade.
   - Options: enqueue in application code at each delete (misses the cascade);
     list the blob store (no list operation; #69 owns that file); an
     `after delete` trigger into `blob_deletions`.
   - Choice: the trigger.
   - Reason: atomic with the row deletion, covers the cascade, and reuses the
     durable `BlobCleanupService` queue.
   - Revert: drop the trigger in the migration and enqueue in code.
5. **17:20, defaults.**
   - Choice: 200 files and 1 GiB per user (a prompt carries at most 10 × 25
     MiB = 250 MiB; the store is 8 GiB); unused uploads kept 6 hours; used ones
     kept (TTL 0, decision 8); pending rows 10 minutes (a constant: a live
     upload already has its bytes in memory); job every 5 minutes.
   - Revert: change the defaults in `config.ts` and `.env.example`.
6. **17:25, marking use before queueing the prompt.**
   - Options: mark use before or after `send`.
   - Choice: before.
   - Reason: the update serializes with the retention delete (row lock), so a
     queued prompt never names an attachment the job is deleting. A send that
     then fails leaves the attachment marked used, so it is kept like any used
     one.
   - Revert: move the update after `send`.
7. **17:27, backfill.**
   - Choice: existing rows become `ready` and count as uploaded at migration
     time; those a `session.prompt` command names count as used at migration
     time.
   - Reason: no upload time was recorded, and they must not vanish at the first
     sweep.
8. **17:55, used attachments kept by default, and the final migration number
   (orchestrator's request).**
   - Context: deleting used attachments 7 days after their last use would
     silently remove files shown in old session history, which the brief did not
     ask for.
   - Options: a 7-day default; opt-in.
   - Choice: `ORCH_ATTACHMENT_REFERENCED_TTL_HOURS` defaults to 0 (keep while
     the owner exists); a positive value deletes used ones that long after their
     last use. The migration is renamed `0019-attachments-retention`.
   - Revert: change the default in `config.ts`, `.env.example` and
     `docker-compose.yml`.
9. **18:00, one commit for the round.**
   - Context: the orchestrator asked for the opt-in TTL, the migration number,
     the review fixes and the pending-attachment 409 in one commit; `2e0a3032`
     and then `29a436c4` were already pushed.
   - Choice: amended them into `8fdbb450` and pushed with `--force-with-lease`
     to this branch only.
10. **18:00, temporary files of interrupted writes.**
    - Context: review thread on interrupted uploads; `local-disk-blob-store.ts`
      must not change (#69).
    - Options: queue each temporary name (unknown: a random UUID chosen inside
      `put`); list the directory (no list operation); one directory per
      attachment.
    - Choice: one directory per attachment (`…/<id>/data`).
    - Reason: the existing recursive `deletePrefix` then covers the temporary
      file, with no store change.
    - Revert: make `attachmentBlobKey` return `attachmentBlobPrefix`.
11. **18:20, bound used attachments per user (review round 2).**
    - Context: used ones leave the draft quota and are kept by default, so one
      user's retained bytes were unbounded in the shared store.
    - Options: count used ones in the draft quota again (lifetime lock-out at
      200 files, rejected in decision 1); refuse prompts above a cap (blocks
      work in progress); a separate total byte cap at upload.
    - Choice: `ORCH_ATTACHMENT_MAX_USER_TOTAL_BYTES`, default 2 GiB, checked at
      upload; used ones are never deleted to make room.
    - Reason: bounds each user's share of the store and keeps history intact;
      the draft quota is unchanged.
    - Revert: raise the setting very high.
12. **18:25, one push for round 2.** As the orchestrator asked, the flat-key
    test (`6b77c904`) waited for round 2's result. Round 2's fixes are separate
    commits (red test, then fix) pushed as fast-forwards, with no history
    rewrite.
13. **18:40, bound the number of attachments per user (review round 3, the
    orchestrator's ruling).**
    - Context: empty files used in prompts escaped the draft count and both byte
      caps but each takes a directory and a file.
    - Options: charge a minimum size per attachment in the byte cap; a total
      count cap.
    - Choice: `ORCH_ATTACHMENT_MAX_USER_TOTAL_COUNT`, default 10000, checked
      with the byte caps.
    - Revert: raise the setting very high.
14. **18:45, rebase and one push for round 3.** Rebased onto `origin/main`
    (`4bb9f030`, which includes #75's migration `0015` and #78), resolving the
    `database.ts` conflict by keeping both migrations; this migration stays
    `0019`. Pushed once with `--force-with-lease` pinned to the reviewed head
    `051ee9c1`. The rebase changed every commit SHA: see the map under
    Verification.
15. **19:05, rebase after #73 and #74 (GitHub reported a conflict).** Rebased
    onto `origin/main` `5d2b8a3b`; `database.ts` keeps `0015`, `0016` and this
    `0019`. Pushed with `--force-with-lease` pinned to `9e21e43b`.
16. **19:20, migration renumbered `0018` (orchestrator's request).** #69 can
    only rebase after #70 merges, so #76 merges right after #70 and takes
    `0018`; #69 becomes `0019`. One commit (`d5f9511c`) renames the file, the
    import and key in `database.ts`, and the test and comment references.
17. **20:05, rebase after #70, and the stop re-check (the orchestrator's go
    after #70 merged).**
    - Context: #70 conflicted in `database.ts` and `server.ts`. Re-reading the
      merged code showed #73's late `findDetach` re-check in `send()`, which the
      attachment path (its own transaction since round 2) skipped.
    - Options: route the attachment path back through `send()` (loses the atomic
      marks); re-check inside the transaction.
    - Choice: re-check inside the transaction, with the same 409 "Session is
      stopping".
    - Revert: remove the `findDetach` check at the top of the prompt
      transaction.

### 2026-12-12 20:37 CET — PR #79 (attachment delivery to agents): worker decisions

- 2026-12-12 18:22 CET. Storage compatibility. Considered depending directly on
  #76 and supporting both schema versions during review. Chose a compatibility
  read for readiness before #76 lands, with nested blob lookup first and flat
  fallback. Switch the readiness query and the integration fixture to #76’s
  typed schema after the rebase. Revert the route change to remove this
  compatibility read.
- 2026-12-12 18:23 CET. Stream integrity. Considered pre-reading the entire blob
  and checking only on the runner. Chose one streaming server pass that
  withholds the final chunk and an independent runner check. This bounds the
  server’s memory while identifying corrupted storage. Revert the server stream
  wrapper to remove that check.
- 2026-12-12 18:24 CET. Driver delivery. Considered embedding every file through
  ACP and passing local references. Chose embedded ACP images and supported
  resources, ACP links for other types, and named paths plus `localImage` inputs
  for Codex. The pinned ACP adapter skips embedded binary formats such as ZIP.
  Session-owned storage keeps local references readable for later turns. Revert
  the individual driver mapping or the runner’s attachment staging to remove it.
- 2026-12-12 18:25 CET. Capability negotiation. Considered advertising from
  every runner and limiting it to the built-in registry. Chose the built-in
  registry because a replacement driver factory can attach drivers that lack
  file support. Revert the capability line to disable attachment delivery
  negotiation.

- 2026-12-12 18:48 CET. Final HTTP errors. Tests reproduced retries after a
  broken 401, 404, or 410 body. Chose to discard error bodies without letting
  cleanup failures change the retry decision. Revert
  `fix(runner): honor final attachment download statuses` to restore the
  previous behavior.

- 2026-12-12 19:03 CET. Claude inline budgets. Review reproduced unbounded
  base64 and text embedding. Considered embedding every supported file or
  linking files that exceeded an inline budget. Chose non-text limits of 3 MiB
  per file and 12 MiB across all inline files, with 32 KiB per text file and 64
  KiB of text total. This reserves provider request and context capacity and
  gives larger files a readable ACP path. Revert
  `fix(runner): bound inline Claude prompt attachments` to restore the prior
  mapping.

- 2026-12-12 19:31 CET. Staged file extensions. Review found that Claude links
  pointed to extensionless images and PDFs. Considered reusing a checked
  display-name suffix or assigning a fixed suffix from the media type. Chose the
  fixed suffix so image and PDF readers can identify the file while the staged
  name stays independent of the upload name. Revert
  `fix(runner): preserve attachment media extensions` to remove those suffixes.

- 2026-12-12 20:04 CET. Browser environment sweep after #70. Considered
  filtering the runner route and supplying its parameters in the sweep. Added a
  session fixture and a valid attachment UUID so the cookie-only sweep still
  exercises every API GET route and checks response bodies for both environment
  values. Revert `test(server): include runner attachments in environment sweep`
  to remove the fixtures.

### 2026-12-12 21:06 CET — PR #72 (command receipts and delivery, F12): worker decisions

- 2026-12-12 16:15 CET. For receipt retention, considered a fixed cache, an
  outbox watermark and explicit settlement. Chose sandbox-scoped settlement
  confirmations and bounded reconnect queries so commands can settle out of
  order without schema changes. To revert, roll back both sides of the
  negotiated exchange. Existing stored events and outbox rows remain valid.
- 2026-12-12 16:17 CET. For overdue acknowledgements, considered same-socket
  resend and reconnect. Chose reconnect with a deadline for capable runners to
  reuse their existing resend path and avoid queued duplicate frames on a slow
  socket. To revert, disable deadline-driven reconnects and keep polling.
- 2026-12-12 16:18 CET. For the input/Stop race, considered draining accepted
  input before Stop and retaining bounded Stop with an explicit cancellation
  notice. Chose the latter so Stop can still interrupt work and complete when
  the runner is offline. To change it, define and implement a drain policy and
  update the advertised cancellation behavior.
- 2026-12-12 16:46 CET. GitHub reported a conflict after #64 merged. Rebased
  onto `d19cc512` and kept both the sandbox-end subscription and the command
  poll timer in the gateway lifecycle. The two behaviors can be reverted
  independently.
- 2026-12-12 17:06 CET. Orchestrator classified the initial review checkout
  failure as pre-existing after the branch and clean-main repeat comparison.
  Authorized one plain gate rerun on the same head. If that assertion recurs,
  stop and report the gate log.
- 2026-12-12 17:36 CET. GitHub reported another conflict after #62 and #71
  merged. Rebased onto `99903b76`, preserving `scripts`, `environment` and
  `command.receipts` in the runner advertisement and its exact test assertion.
  These capabilities are negotiated independently.
- 2026-12-12 17:56 CET. The review found that an overdue acknowledgement could
  cause repeated reconnects while a single session reloads, interrupting other
  sessions on the shared socket. Replaced the deadline disconnect with a
  same-socket retry and deferred retries behind queued input. To revert this
  behavior independently, disable same-socket retries and retain periodic
  polling.
- 2026-12-12 18:17 CET. GitHub reported a conflict after #63 and #65 merged.
  Rebased onto `91a31d98`, preserving the Chromium lifecycle checkpoint
  alongside F12 command receipt persistence. The gate includes the sandbox-image
  scenario because the new base changes the browser runtime and that scenario.
- 2026-12-12 18:45 CET. Orchestrator classified the intermittent screencast
  timeout as pre-existing after the branch and clean-main repeat comparison and
  authorized one plain gate rerun on the same head. If that failure recurs, stop
  and report the gate log.
- 2026-12-12 19:04 CET. GitHub reported a conflict after #73 merged. Rebased
  onto `5d2b8a3b`. F19 represents Stop through its detach command before
  projected status changes, so F12 now reads that intent under the session lock
  before enqueueing input. The gate exercises Stop and restart on the rebased
  head.
- 2026-12-12 20:13 CET. Rebased onto `44151898` after #70 merged. Kept project
  settings under the implemented routes and the task-stop and review-delivery
  `CommandAccepted` descriptions. The new script-stop caller supplies the shared
  cancellation notice required by its existing response type.
- 2026-12-12 20:47 CET. Rebased onto `adc06e15` after #76 merged. The attachment
  prompt path retains its transaction for the reference marks and returns the
  same cancellation notice as a plain prompt. An assertion on the raw API
  response verifies that the notice appears on the wire.
- 2026-12-12 21:19 CET. Rebased onto `a618c00e` after #79 merged. The F12 commit
  series is unchanged by the rebase. Attachment prompts retain the cancellation
  notice, and the runner download route is covered by workspace type checking
  and integration tests.

### 2026-12-12 21:16 CET — PR #69 (automations and artifacts on the server, O1): worker decisions

- 2026-12-12 10:32 CET. Scheduled runs need restart-safe reservation and launch.
  Considered one long worker and two durable jobs. Chose separate reservation
  and launch transactions so the firing exists before creation and the session
  and prompt commit only once. To revert, combine them in one transaction at the
  cost of the recoverable intermediate reservation.
- 2026-12-12 10:38 CET. History pruning and idempotence have different
  lifetimes. Considered retaining the firing identity on the visible run alone.
  Chose compact firing receipts keyed by automation and UTC minute so delayed
  deliveries remain idempotent after pruning. An older active run is hidden from
  the history and retained until it finishes so it can still prevent an overlap.
  To revert, use the run history as the deduplication window.
- 2026-12-12 10:40 CET. Older runners cannot parse the new prompt source.
  Considered refusing delivery and stripping the source at the gateway. Chose to
  deliver the prompt without a source when the capability is absent so the
  scheduled work still runs. To revert, reject delivery on runners that lack the
  capability.
- 2026-12-12 10:45 CET. Artifact validation precedes publishing metadata.
  Considered buffering bytes or streaming them into the BlobStore. Chose atomic
  streaming under the advertised byte budget, with F21 deletion intents for
  interrupted and removed uploads. To revert, restore the previous BlobStore API
  and replace the artifact writer with a bounded buffered adapter.
- 2026-12-12 10:46 CET. Upload IO can outlast an event-ingest transaction.
  Considered locking the session for the entire transfer. Initially chose a
  per-session upload lock and a short session lock at publication. Review found
  that the upload lock still held a database connection. The follow-up below
  replaces it.

- 2026-12-12 14:53 CET. Admission cooldown must survive skipped runs, history
  pruning and restarts. Considered reading the most recent admitted history row
  or storing the timestamp on the automation. Chose the automation row so the
  overlap and time checks can share its transaction lock. To revert, remove the
  persisted timestamp and the elapsed-time check together.

- 2026-12-12 15:29 CET. Review found that slow request bodies held the shared
  blob mutation queue and consumed pooled database connections. Considered
  buffering bytes, maintaining transfer locks, and reserving disk space before
  streaming. Chose byte reservations with unique staging files and a
  publication-only session row lock. To revert, move transfers back into the
  queue and upload transaction, which reintroduces the blocking behavior.
- 2026-12-12 15:29 CET. Review found that a valid delayed artifact event was
  refused after user deletion. Considered a separate deleted-ID table and a
  deletion timestamp on the verified upload. Chose a timestamp to retain
  ownership, integrity, and idempotent request IDs on the same row. To revert,
  replace retained upload metadata with a separate durable record.

- 2026-12-12 16:05 CET. Comparing millisecond pickup times skipped on-time
  15-minute firings. Considered a blanket tolerance and comparing UTC minutes
  for consecutive scheduled runs. Chose UTC minute precision for actual
  admission times of scheduled pairs. The server persists the last admitted
  trigger alongside its timestamp, preserving exact elapsed time for manual runs
  and rejecting genuinely late pickups. To revert, compare exact times for every
  pair and remove the trigger column.
- 2026-12-12 16:05 CET. Rechecking an unchanged agent prevented pausing and
  renaming after catalog drift. Considered validating on each edit or only upon
  new agent choices and enabling. Chose the latter to keep pause and rename
  available. To revert, validate on every edit.

- 2026-12-12 16:28 CET. Blob quota refusals were mapped to a retryable 500.
  Considered 413 for a configured size limit and 409 for a storage quota. Chose
  the existing final `limit_reached` response for BlobStore object, session, and
  store limits. The protocol's 100 MiB request cap keeps its 413 response. To
  revert, restore the generic storage error mapping.

- 2026-12-12 16:44 CET. Review found that a terminal launch job could leave the
  reservation in starting until restart. Considered requeuing it from admission
  or failing it once no work is pending. Chose to mark it failed under the
  admission lock and keep its last admitted start for the cooldown. To revert,
  restore the original overlap check and recover missing jobs only at startup.

- 2026-12-12 17:20 CET (Europe/Paris). When #62 merged while the previous head
  ran CI, O1 and the history-budget change both touched the migration registry,
  job types, Compose settings, and ingest rejection result. Keeping only one set
  would drop working behavior. Retained both migration entries, automation jobs,
  the history-budget stop reason, and the respective limits. Reused the single
  ingest rejection field for both checks. Revert by dropping the O1 commits on
  top of #62.

- 2026-12-12 18:21 CET (Europe/Paris). Assigned `0018-automations-artifacts` to
  follow the three earlier migrations. Renaming the file and registry key
  preserves Kysely migration order. Keeping the former number would collide with
  #73. The migration SQL is unchanged. Before merge, reverse the rename and
  registry edits together if the merge order changes.

- 2026-12-12 18:36 CET (Europe/Paris). When #75 moved reported model catalogs to
  per-user rows, automation validation needed the same owner boundary as
  `/api/drivers`. Kept a shared lookup that takes the authenticated owner. An
  independent lookup or a global catalog could diverge from the driver list.
  Reverse by removing the O1 validation path and using the existing
  owner-filtered driver listing.

- 2026-12-12 19:11 CET (Europe/Paris). When #73 landed, its event projection,
  permission tracking, and sandbox stop reasons shared code with O1. Kept F19’s
  ingestion imports and stop payload alongside artifact verification and
  automation jobs, and registered `0018` after `0016`. Keeping either
  implementation alone would drop existing behavior. Revert by dropping the O1
  patches on top of F19.

- 2026-12-12 20:00 CET (Europe/Paris). When #70 landed, rebased O1 on the shared
  worker creation path and owner-scoped driver lookup, kept schedule
  synchronization inside the project update transaction, and assigned `0019`
  after #76. Keeping O1’s earlier copies would duplicate agent resolution and
  omit worker settings. The migration SQL is unchanged. Before merge, reverse
  the file and registry rename together if the merge order changes. Reverting
  the worker integration also requires reverting the dependency on the shared
  creation path.

- 2026-12-12 20:30 CET (Europe/Paris). When #76 merged during the #70 gate, its
  migration entry and retention startup shared lines with O1. Preserved
  `0018-attachments-retention` before `0019-automations-artifacts` and started
  both retention and automation workers. Choosing one side would omit a
  scheduled job or migration. Revert by dropping the O1 patches on top of #76.

- 2026-12-12 20:44 CET (Europe/Paris). When #79 merged during the #76 gate, its
  runner attachment controller registration conflicted with O1’s two controller
  registrations. Kept all registrations so each normal route stays reachable.
  Revert by dropping the O1 patches on top of #79.
