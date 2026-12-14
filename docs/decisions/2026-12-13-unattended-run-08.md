# Decisions: Unattended run, part 8

[Decision log index](../../DECISIONS.md)

### 2026-12-13 06:20 CET — orchestrator-99 (G2) archived; orphaned test containers listed

orchestrator-99 (G2) archived after cleanup. Orphaned test containers to remove
in the final cleanup (vitest pids gone): orch-test-pg-28998, orch-test-pg-78857,
orch-test-pg-81749, orch-test-pg-16954.

### 2026-12-13 06:39 CET — Final verification: gate passed on 9e05924; secret scan clean

Official verification on main 9e05924: GATE PASS e2e=yes ui=yes (full gate incl.
integration, e2e and browser smoke test); e2e 3x in a row running. Secret scan
of 9e05924 (GitHub/GitLab/Anthropic/AWS/Slack token patterns, private-key
headers, tracked .env files): clean; 4 matches, all fixtures or placeholders
(docs/github.md 'MIIE...' placeholder, a header-only test string, a random-line
test value, a truncated 2-line sample PEM in source-control-secrets.test.ts);
only deploy/compose/.env.example is tracked.

### 2026-12-13 06:45 CET — Final verification: e2e passed three times in a row on 9e05924

Official final verification on main 9e05924 (all code merged): GATE PASS e2e=yes
ui=yes (install, lint 35 s, typecheck, unit tests 75 s, build, docs, integration
815 s, e2e + browser smoke test 232 s; 06:19-06:38), then scripts/e2e.sh 3/3 in
a row PASS (118 s, 119 s, 119 s; 06:39-06:45). GitHub CI on 9e05924 green.

### 2026-12-13 06:47 CET — Docker cleanup of the orphaned test containers

Docker cleanup: removed the 4 orphaned orch.managed=test containers
(orch-test-pg-28998, -78857, -81749, -16954) with their anonymous volumes; no
orch.managed test container, volume or network left. The remaining volumes
(orchestrator_pgdata and 3 orch-sbx-*-data) carry orch.instance=orchestrator,
the owner's running instance: untouched.

### 2026-12-13 06:18 CET — PR #92 (GitLab server, G2): worker decisions

1. **2026-12-13 01:42 CET, revised 04:00 CET — One shared store, G1's. Rebased
   onto G1's accepted head, G1's commits dropped.**
   - Context: G1 and G2 both need connection rows, sealed secrets and states,
     and were started at the same time.
   - Options:
     - two stores;
     - wait for G1 to merge;
     - agree on a shape and share one commit.
   - Choice: I proposed the shape to G1 (`orchestrator-98`) and G1 built it.
   - While both PRs were open, this branch carried G1's commits unchanged. It is
     now rebased onto G1's accepted head, without them.
   - Reason: no duplicate tables, and a rebase drops the duplicate commit.
   - Revert: rebase onto main after G1 merges (automatic).
2. **01:48 CET, revised 02:40 CET — Consumers (credential route, sync, opening,
   generic routes) are G1's; this PR adds the GitLab side, a hook, and the
   hook's three calls on top of G1's code.**
   - Options:
     - move the credential route here too (G1 rewrote the same function);
     - have G1 call the hook. G1 declined: its PR cannot depend on types that
       exist only in this one.
   - Choice: G1's two commits are carried unchanged, and the calls are added in
     a commit of this PR (`324efbb4`).
   - Revert: drop that commit.
3. **01:38 CET — The open risk: try, and treat GitLab's refusal as a refusal for
   the project.**
   - Context: the docs say the project access token endpoint wants a personal
     access token.
   - Options:
     - never declare push for OAuth connections;
     - try, and fall back.
   - Choice: try, as the contracts define. A 401 that survives a refresh, while
     `GET /user` still works with the same token, counts as `forbidden`.
   - Reason: the docs do not forbid OAuth; GitLab's API usually treats OAuth
     tokens like personal tokens; a wrong guess costs one refused request per
     project per hour.
   - Revert: drop `repository_push` from GitLab in `gitLabCapabilities`.
4. **01:50 CET — OAuth tokens stored as three secrets (`access_token`,
   `refresh_token`, `oauth_grant`), registered as expiring values.**
   - Context:
     - G1's secrets service registers values permanently, and a grant is
       replaced every two hours;
     - a single JSON blob would register the blob, not the tokens, at start;
     - a background refresh has no request to derive the redirect URI from.
   - Choice: separate secrets; the redirect URI stored with the grant; tokens
     written and opened by `GitLabConnections` with `secrets.addExpiring`.
   - Revert: use `SourceControlSecrets.put` and `get`.
5. **01:50 CET — The access token is cached in memory per connection.**
   - It is a rebuildable cache: a restart costs one read.
   - A 401 drops it and refreshes under the row lock only when the stored token
     is the rejected one.
6. **01:51 CET, revised 02:40 CET — Admin check on the GitLab routes: G1's
   `requireAdmin` (`Me.admin`).**
   - A first-account fallback was dropped once G1's `AuthService` set
     `Me.admin`.
   - The callback consumes the state only for an admin's login.
7. **01:56 CET — Ending a session revokes its tokens on the `session.changed`
   signal.**
   - Options: a call in `EventLogService.advance` (core, invasive); a sweep job.
   - Choice: the signal, then Postgres says whether the session ended. A lost
     signal only delays the revocation to each token's scheduled one (at most an
     hour).
   - Revert: call `revokeOutstanding` from the session's terminal transition.
8. **01:56 CET — A session's push issuances, rotations and revocations share an
   advisory lock.**
   - Reason: two concurrent rotations of the same token make GitLab revoke the
     family.
   - Cost: a pooled connection held during the GitLab call, at most 25 s.
9. **02:00 CET — GitLab reviews without a time are dated when the sync first
   sees them in their state (`withFirstSeenTimes`).**
   - Context: `decidingReviews` drops reviews without `submittedAt`, so a GitLab
     "requested changes" never counted.
   - The spec says: "else when the server first saw the approval".
   - Revert: pass `null` as the third argument of `toPullRequestCopy`.
10. **01:45 CET — `listCheckRuns` on GitLab refuses (`validation`).** Checks
    belong to a merge request's head pipeline; reading a commit's statuses at
    large is what the contract forbids. `getCombinedStatus` answers an empty
    `pending` status, as specified.
11. **02:01 CET — Not in this PR: GitLab patterns in
    `scripts/check-staged-secrets.sh`.** The brief is "server only". It is a
    follow-up.
12. **02:38 CET — `issueExclusive` wraps every write credential, GitHub's too.**

- It costs one advisory lock and one query per push request; for GitHub it
  finds no token to rotate.
- Revert: wrap only connections whose provider revokes by id.

13. **02:38 CET — The end-to-end credential test points the session row's
    `repo_url` at `https://<fake host>/acme/widgets.git` directly.**

- The API takes public repository URLs only, and the protocol's
  `repositoryKey` takes `https` only. The fake GitLab serves `http` on a
  loopback port.
- The registry matches the host and port, and the connection calls the fake's
  `http` base URL.

14. **02:35 CET — G1's foundation commit fixed the issuance column list too,
    with a different comment.** G1's version is kept; my commit for it
    (`57633a52`) is gone from the branch.
15. **03:00 CET — An intermittent failure in my rotation test was a bug in the
    test (`710364bd`).**

- `Promise.all` answers in array order, not in the order the two serialized
  issuances ran.
- The test now takes the order from the tokens themselves. The run counts
  before and after are in Verification.

16. **04:00 CET — A token GitLab issued while its connection was being removed
    is revoked at once.**

- G1's `settle` takes `FOR SHARE` on the connection row and answers false
  when the removal committed first. The token is then never handed out, but
  GitLab issued it.
- `recordIssued` gets `revokeNow` and enqueues the revocation immediately,
  instead of at the token's announced expiry.
- Covered by an end-to-end test that delays GitLab's answer and removes the
  connection meanwhile. Without `revokeNow` it times out.

17. **04:50 CET — Review (P1): bound the sandbox token transactions so their own
    reads never starve the pool.**

- Context: `issueExclusive` and the revocation worker hold a pooled
  connection (the session's advisory lock) while GitLab answers. Inside, a
  cold OAuth grant read or a refresh checks out another connection. Ten at
  once held the whole pool of 10, each waiting forever; a test reproduced it.
- Options:
  - a lease table instead of the advisory lock, so no connection is held;
  - passing the transaction into the provider's token source, which would not
    cover a refresh's own row lock;
  - bounding the holders before they check out a connection.
- Choice: a process-wide semaphore of 3 slots (`SANDBOX_TOKEN_LOCK_HOLDERS`),
  shared by issuances and revocations and taken before the transaction.
  - Waiters hold no connection.
  - An issuance's wait shares the credential route's deadline and fails with
    `timeout` (`host_unavailable`).
- Revert: drop the `Slots` wrapper in `gitlab-token-revocations.service.ts`.

18. **04:55 CET — Review (P2): a token is recorded under the session's lock,
    before the next issuance.**

- `issueExclusive` records the new token and settles the rotated row inside
  its locked transaction. Before, settlement came after the lock and an
  overlapping push could rotate the replaced token again, which revokes the
  family.
- `rotatable()` takes the newest recorded token by GitLab's token id,
  whatever the row's outcome.

19. **04:55 CET — Review (P2): settlement share-locks the session row.** A token
    GitLab issued while the session ended is withheld (`session_closed`) and
    revoked at once (`revokeIssuedNow`).
20. **04:55 CET — Review (P2): the rotated issuance is settled by its row id**,
    not by GitLab's numbers, which another GitLab instance can share.
21. **04:55 CET — Review (P2): a push token whose bot was not confirmed
    External, and whose revocation failed, is recorded and revoked at once.**

- The provider throws `UnsettledTokenError`, which carries the token.
- `issueExclusive` records it on a row of its own (outcome `failed`) and
  enqueues its revocation.
- A removal's cleanup waits for any recorded, unsettled provider token.

22. **05:25 CET — Review round 2 (P2): one deadline bounds the push issuance's
    wait for the session's lock too.**

- `lock_timeout` is set to the time left before `pg_advisory_xact_lock`.
  Postgres's `55P03` maps to `timeout`.
- `issueExclusive` takes a `deadline` in place of a signal. The route spends
  what is left of it on GitLab's answer.

23. **05:25 CET — Review round 2 (P2): settlement locks the issuance's own
    row.** A token a newer request of the session rotated before it was handed
    out is withheld with a transient `host_unavailable`. The runner's broker
    treats every refusal alike and asks again at the next git operation.
24. **05:25 CET — Review round 2 (P2): the OAuth code is exchanged inside a
    transaction holding the live connection row (`FOR UPDATE`).**

- A removal either commits first (no code is exchanged) or waits until the
  grant is stored, and its cleanup revokes it. No grant exists without a copy
  the server can revoke.
- Cost: that row is held during GitLab's answer, at most its 15 s timeout,
  once per authorization.

25. **05:55 CET — Review round 3 (P2): a push credential is settled under the
    session's token lock (`withSessionLock`), taken before the row locks.**

- A rotation in flight (from GitLab's call to its bookkeeping) commits first.
  Settlement then sees the old row settled and withholds the token.
- It uses the same slots and deadline as an issuance. If the lock is not free
  within 5 s, the request is recorded failed and its token revoked at once
  (`busy`).
- Settlement moved to a module function (`settleIssuance`) so a test drives
  it directly.

26. **05:55 CET — Review round 3 (P2): `revokeGrant` holds the connection row
    `FOR UPDATE`**, the refresh's lock. It revokes the current pair and deletes
    the stored pair before releasing the lock, so a refresh in flight finishes
    first and a later one finds no grant.

- The refresh path keeps accepting a removed row: the spec ("Removing a
  connection") keeps the grant, and refreshes it, for the revocations of the
  connection's outstanding sandbox tokens. Refusing it would stop those
  revocations once the access token expires.
- Deleting the pair under the lock gives the same guarantee: no refresh can
  follow the final revocation.

### 2026-12-14 19:26 CET — Repair out-of-order agent-instructions migration

- PR #166 merged `0903-user-profile` before PR #167 merged
  `0902-agent-instructions`. Databases upgraded between those merges failed
  Kysely's migration order check when they next started.
- Move the agent-instructions migration to `0904-agent-instructions`. Startup
  renames any previously applied `0902` history row and advances its timestamp
  past the latest recorded migration. Databases without `0902` apply `0904`
  at startup. Both histories converge with strict ordering enabled.
- Assign migration numbers at merge time. Never merge a higher migration
  number before a lower one.
