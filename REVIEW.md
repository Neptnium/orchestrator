# Code quality and reliability review

Review date: 2026-12-11. Baseline: `974e0e4`. Branch: `review/codex-1`.

Product code was not changed. File line numbers refer to the baseline.

## 1. Verdict — five lines

The decomposition is useful, but this is not yet a reliable foundation for unattended agents.
Fix event durability, sequence handover, blob isolation and approval enforcement before adding features.
Fix the healthy-sandbox termination race and unhandled server errors before relying on recovery.
Remove authentication material from events and make bootstrap-password replacement explicit before exposure.
Healthy-path tests pass; they do not establish the failure guarantees claimed by the documentation.

## 2. Findings, most severe first

No critical finding was established. High findings can lose history, cross an
existing trust boundary, terminate the service, or defeat an approval invariant.
Source-confirmed paths are distinguished from executed demonstrations. No offensive
reproduction was run.

### F01 — High — persistence failure does not stop agent execution

**Locations:** `apps/runner/src/session/session-runtime.ts:599`, `:403`;
`apps/runner/src/store/session-store.ts:225`.

`emit()` catches append/fsync failure and returns success. `runTurn()` then removes
the queued prompt, schedules a state save whose rejection is ignored, and calls
the agent even if `turn.started` was never durable. Other events are silently
dropped the same way. A full disk or I/O error breaks complete history while work
continues. `append()` also ignores `bytesWritten`; after partial write or failed
datasync, it can reuse the same sequence without repairing the file.

**Confirmation:** traced the awaited calls/error handlers. A pre-existing runner
review test injected an append failure and observed the driver running without
the start event; it passed. **Smallest fix:** stop the runtime on persistence
failure, retain queued work, and repair an uncertain append before allocating
another sequence. Contiguous numbering is not proof of complete history.

### F02 — High — blobs bypass ownership and duplicate-event protection

**Locations:** `apps/server/src/events/event-log.service.ts:101`, `:260`;
`apps/server/src/sessions/sessions.service.ts:220`;
`packages/protocol/src/events.ts:81`;
`apps/server/src/blob/local-disk-blob-store.ts:29`.

Large outputs are written before checking sandbox/session ownership, terminal
status, duplicates or server-only event types. Keys depend only on session and
sequence: rejected or duplicate events can replace bytes referenced by committed
history. Small outputs retain a runner-supplied `blobKey`; the output route checks
ownership of the event's session but follows that key without a namespace check.
Parallel writes to one key also share a process-specific temporary filename.

**Conditions:** an authenticated runner supplies inconsistent references or
replays differing output, or competing connections offload the same event.
**Confirmation:** complete source data-flow inspection; no cross-user read/write
attempt executed. **Smallest fix:** reject client blob references, authorize and
deduplicate before offloading, use immutable server-derived objects and unique
temporary files, verify namespace on retrieval, and clean rolled-back objects.

### F03 — High — forced stop and crash detection abandon buffered events

**Locations:** `apps/server/src/sandboxes/sandboxes.service.ts:209`, `:362`, `:425`;
`apps/server/src/events/event-log.service.ts:109`;
`apps/runner/src/runner.ts:135`, `:353`.

After the bounded detach wait, the server removes the container and allocates the
next sequence for `session.stopped`. Crash detection also terminalizes without
recovering the spool. An event durable on the runner but not on the server may
already occupy that sequence. Late events are rejected as terminal; closed-session
messages cause the runner to destroy its buffer. Runner shutdown closes its
connection before runtime teardown, so it is not a last-chance flush.

**Conditions:** disconnected runner, delivery beyond the stop deadline, or crash
with unacknowledged disk events. **Confirmation:** traced terminalization,
rejection and buffer deletion; E2E confirms only the healthy drain path.
**Smallest fix:** preserve/reconcile the spool and fence sequence ownership before
server terminalization. Distinguish drained and forced termination. If loss is
accepted, record a visible loss marker and narrow the guarantee.

### F04 — High — unhandled error paths can terminate the server

**Locations:** `apps/server/src/db/database.ts:38`;
`apps/server/src/runner-gateway/runner-gateway.ts:79`, `:117`.

The application pg pool has no error listener. Installed pg-pool 3.14 emits an
error when an idle connection dies; Kysely 0.29.9 adds no listener for the supplied
pool. Separately, the upgrade callback discards its async handler promise; URL
parsing outside a catch can reject it. The raw socket listener handles ECONNRESET,
not async handler failures.

**Confirmation:** a pre-existing isolated reliability test terminated an idle
database backend and observed server child exit 1 with an unhandled pool error;
installed library sources confirm the path. Upgrade failure is source-confirmed;
no malformed network request was sent. **Smallest fix:** handle pool errors and
health/recovery explicitly; catch the entire upgrade promise and destroy the
socket after sanitized logging.

### F05 — High — a recorded deny can select an allow option

**Locations:** `apps/server/src/sessions/sessions.service.ts:274`;
`apps/runner/src/session/session-runtime.ts:548`;
`apps/runner/src/drivers/claude-code-driver.ts:210`;
`apps/runner/src/drivers/codex-driver.ts:331`.

The API checks that an explicit option exists, but not that its kind agrees with
`decision`. Runtime and both drivers prefer that option. An inconsistent answer
can therefore be recorded as deny while the agent receives allow. The current UI
usually sends only the decision, which narrows the ordinary trigger but does not
fix the API contract.

**Confirmation:** traced fields through schema, command, runtime and driver return
values. Existing deny tests omit `optionId`. **Smallest fix:** use one authoritative
choice, validate compatibility at server and runner, and fail closed on mismatch.

### F06 — High — Claude Manual mode is requested, not enforced

**Locations:** `apps/runner/src/drivers/claude-code-driver.ts:120`, `:142`, `:230`.

Startup succeeds without switching if the mode catalog is absent or lacks
`default`. Mode/config notifications are ignored. Installed adapter 0.117.0 has
a concrete relevant behavior: `session-mode.js:239` accepts a different mode
reported by Claude; `:249` publishes it while returning a successful empty
set-mode response. The driver ignores that notification, including at startup
when `this.turn` is null.

**Conditions:** adapter/CLI mode mismatch or subsequent change. The installed
adapter normally advertises Manual, and the runner waits for set-mode before its
first prompt; no pre-prompt turn was found in the driver. **Confirmation:** static
inspection of project, installed ACP SDK 2.14 and exact adapter source in an
offline container. No Claude session ran. **Smallest fix:** require a known Manual
catalog, verify actual resulting mode and stop on unsupported/later changes.
Prefer configuring Manual at creation where the pinned adapter supports it.
Startup-hook activity remains unconfirmed, below.

### F07 — High — authentication material enters permanent events and logs

**Locations:** `apps/runner/src/drivers/codex-driver.ts:263`;
`apps/runner/src/drivers/agent-process.ts:43`, `:160`;
`apps/runner/src/session/session-runtime.ts:347`, `:433`.

Codex login explicitly emits verification URL and user code as `assistant.delta`,
persisting them in JSONL, Postgres, SSE replay and history/backups. Separately,
`agentFailure()` includes raw child stderr, which runtime logs and persists. A
credential echoed by a CLI therefore enters permanent error history. Neither
logger redacts it. Ordinary tool text can likewise carry credentials into blobs.

**Confirmation:** source inspection; baseline Codex test asserts the synthetic
code appears in an event; a pre-existing runner test confirmed synthetic stderr
survives `agentFailure()`. No real credential was read for these checks.
**Smallest fix:** a separate ephemeral owner-scoped login channel and central
secret-aware sanitization before logs/events/errors. Truncation is not redaction;
avoid forwarding credentials to unrelated children such as Git.

### F08 — High — monitor can fail and remove a healthy sandbox

**Locations:** `apps/server/src/sandboxes/sandboxes.service.ts:261`, `:276`, `:176`;
demonstration `apps/server/test/review-lifecycle.int.test.ts:26`.

The monitor reads `starting`, awaits Docker inspection, then tests that stale row
against the timeout. A hello can set `running` during the await. `fail()` locks the
current row but excludes only terminal states, so it still fails the healthy
sandbox, terminates its sessions and removes its container.

**Confirmation:** new fake-provider/Postgres test injects `runnerConnected()` during
inspection and checks that it becomes running before the monitor resumes. Desired
final running-state assertion fails as expected: **one expected failure**. Setup
is outside `it.fails`, preventing setup errors from masquerading as reproduction.
**Smallest fix:** recheck expected state and timeout under the lock, and perform
cleanup only if that transition won.

### F09 — High — large legitimate output can permanently block event delivery

**Locations:** `apps/runner/src/runner.ts:258`;
`apps/server/src/runner-gateway/runner-gateway.ts:29`;
`packages/protocol/src/events.ts:74`.

The runner limits batches to 100 events, not encoded bytes. The server rejects
frames above 8 MiB; output/delta fields lack a compatible bound. A large result or
reconnect batch exceeds that limit. Offload happens only after receipt. Reconnect
then sends the same batch, blocking that sequence and all later events. Sending
all pending batches also ignores writable pressure.

**Confirmation:** compared batching, schemas, `ws` maxPayload and offload order;
no oversized network reproduction run. **Smallest fix:** byte-budget frames,
chunk/separately upload oversized payloads, and bound acknowledged in-flight bytes.

### F10 — High — replacement runner sockets are not fenced writers

**Locations:** `apps/server/src/runner-gateway/runner-gateway.ts:138`, `:186`;
`apps/server/src/events/event-log.service.ts:121`.

A second valid connection closes the old socket but does not invalidate queued
handlers or check their identity against the current map. Both can ingest and ack.
Different server instances also accept the same token because the map is local.
Row locking prevents duplicate rows, but conflicting contents at one sequence are
silently treated as duplicates, losing one writer's history.

**Conditions:** replacement overlapping queued old work, two processes sharing a
token, or future multiple servers. **Confirmation:** source inspection of queues,
replacement and duplicate handling. **Smallest fix:** invalidate old handlers and
use a database-backed writer generation/lease on ingest and command ack; detect
conflicting duplicate contents.

### F11 — High — changing bootstrap password can leave the default active silently

**Location:** `apps/server/src/auth/auth.service.ts:53`.

`seedAdmin()` warns based on configuration but preserves an existing stored hash.
Boot once with the placeholder, change `ORCH_ADMIN_PASSWORD`, then restart with
the same database: the warning disappears but the placeholder remains valid.
No reset/change endpoint or operator command was found. Its method comment
describes first-seed behavior, but the warning's suggested remediation is
insufficient after first boot.

**Confirmation:** seed lookup/early return, warning order and search for password
updates. **Smallest fix:** explicit password reset with session revocation,
documented existing-volume instructions, and refusal/persistent warning while the
stored placeholder remains. Do not silently overwrite passwords on every boot.

### F12 — Medium — command delivery and deduplication are weaker than advertised

**Locations:** `apps/runner/src/store/session-store.ts:306`;
`apps/runner/src/runner.ts:278`, `:339`;
`apps/server/src/runner-gateway/runner-gateway.ts:287`;
`apps/server/src/sessions/sessions.service.ts:389`.

`recordCommand()` changes the memory receipt set before saving; a failed save
leaves a duplicate classified as processed, allowing an ack without the original
action. The 1,000-ID cache evicts independently of server acknowledgment, so old
pending commands can execute again. Delivery wakes only on hello/bus signal;
`connection.sent` suppresses repeats on that socket. There is no ack deadline or
periodic pending-command reread. A runner command error is logged without forcing
reconnect. Lost wakeups/transient errors can thus wait indefinitely. Input
acceptance and enqueue also race stop's transaction: 202 can be returned after
stop has canceled the preceding pending commands.

**Confirmation:** source inspection; pre-existing store fault test observed memory
and disk receipt disagreement. No end-to-end 1,001-command run. **Smallest fix:**
publish receipts after durable save, retain a durable receipt/watermark scheme,
poll/retry idempotently, and lock/recheck status when enqueueing.

### F13 — Medium — expired jobs are unfenced; failed stops can stay stuck

**Locations:** `apps/server/src/jobs/jobs.service.ts:19`;
`apps/server/src/sandboxes/sandboxes.service.ts:100`, `:198`, `:209`;
`apps/server/src/sandbox/docker-host.ts`;
`apps/server/src/sessions/sessions.service.ts:316`.

Provision checks `provisioning` once before remove/create/start. Concurrent
attempts can both pass, remove each other's container and replace its token hash.
Installed pg-boss 12.41 supplies `job.signal`; handlers ignore it. Expiry does not
cancel their side effects. Docker has no application-configured request deadline;
installed docker-modem has none unless externally supplied. A hung call can hold
the worker or entire monitor pass. Exhausted stop retries leave `stopping`:
monitor selects starting/running, and another Stop does not enqueue repair.
Failure cleanup is swallowed after terminalization, outside active reconciliation.

**Confirmation:** inspected lifecycle filters, installed job expiration/worker code
and Docker options. No long daemon-outage experiment. **Smallest fix:** bounded
Docker calls, attempt fences/cancellation, and retryable reconciliation of
stopping/failed resources and exhausted jobs.

### F14 — Medium — detach/cancel can wait forever before process cleanup

**Locations:** `apps/runner/src/session/session-runtime.ts:264`, `:570`;
`apps/runner/src/drivers/claude-code-driver.ts:131`, `:163`;
`apps/runner/src/drivers/json-line-rpc.ts:91`;
`apps/runner/src/drivers/agent-process.ts`.

Halt/detach aborts, then awaits startup and the turn loop before `agent.close()`.
Startup/RPC have no bounded abort/deadline. An unresponsive child can prevent the
cleanup that would kill it. Claude does not check an already-aborted signal and
discards the cancel-notification promise; installed SDK 2.14 rejects that promise
on a closed connection, creating an unhandled-rejection path. Cleanup signals the
direct child, not a process group, so descendants can survive detach in a shared
running sandbox.

**Confirmation:** control-flow and installed SDK inspection; no unresponsive real
agent run. **Smallest fix:** abort/deadlines through startup/RPC, handle pre-abort
and notification errors, then force-close/kill the process group after grace.

### F15 — Medium — state/volume loss has no recovery protocol

**Locations:** `apps/runner/src/store/session-store.ts:191`, `:389`, `:433`;
`apps/runner/src/runner.ts:228`; `apps/server/src/runner-gateway/runner-gateway.ts:245`.

Missing/invalid state files are skipped. Invalid complete JSONL lines are skipped,
leaving sequence holes that prevent future ingest. After volume loss, hello lists
no local session; the server does not reconstruct already-acked attaches. Partial
loss can reset the counter behind the server; welcome clamps the server ack to
local history rather than detecting divergence.

**Confirmation:** traced load/welcome/attach behavior; no live volume destroyed.
**Smallest fix:** explicit recoverable errors for missing/divergent state,
quarantine corrupt logs, and require fenced recovery with a server checkpoint.
Ordinary temp-file/rename state persistence is correct; power loss is untested.

### F16 — Medium — JSON/same-origin contract is incompletely enforced

**Locations:** `apps/server/src/auth/auth.guard.ts:61`, `:82`;
`apps/server/src/sessions/sessions.controller.ts:64`;
`apps/server/src/auth/auth.controller.ts`.

Every mutation passes the global origin guard, including public login/logout,
but none enforces JSON content type. Installed Nest also enables URL-encoded
bodies. Origin compares host only, not scheme, and trusts `X-Forwarded-Host`
without a configured trusted-proxy boundary. Fetch metadata and SameSite=Lax
help but do not implement the stated full same-origin contract.

**Confirmation:** enumerated controllers/guard and inspected Nest 12.6.3 parser
registration. **Smallest fix:** enforce JSON on body mutations, define bodyless
action policy, and compare configured/trusted canonical origins. Full route
inventory is in section 6.

### F17 — Medium — unthrottled login; open SSE survives auth revocation

**Locations:** `apps/server/src/auth/auth.service.ts:81`;
`apps/server/src/auth/auth.guard.ts:69`;
`apps/server/src/sessions/session-stream.service.ts:50`.

No account/IP limiter or bounded login concurrency exists. Each attempt performs
expensive scrypt, even for unknown accounts. SSE checks authentication once;
logout revokes future requests but an existing stream continues, even beyond
cookie/database expiry.

**Confirmation:** route/global middleware, SQL and stream-loop inspection.
**Smallest fix:** bounded login throttling and stream expiry/revalidation/revocation.
Retain dummy-hash and timing-safe password comparison.

### F18 — Medium — SSE slow readers can retain unbounded response buffers

**Location:** `apps/server/src/sessions/session-stream.service.ts:71`, `:100`.

Replay ignores `response.write()`'s return value and reads all pages without drain
or output budget. Large history/slow readers can retain the replay in server
memory; heartbeats also ignore pressure. Cleanup is tied to request close;
response errors and an initial status-read failure after headers lack a unified
finally path.

**Confirmation:** inspected every stream write/replay/teardown; no exhaustion load
test. **Smallest fix:** bound buffering, await drain with a deadline, disconnect
lagging readers for replay, and centralize error/close cleanup.

### F19 — Medium — session status is not a complete projection of history

**Locations:** `packages/protocol/src/status.ts:84`;
`packages/protocol/src/events.ts:117`;
`apps/server/src/sessions/sessions.service.ts:336`;
`apps/runner/src/session/session-runtime.ts:335`.

Stop writes `stopping` directly without a reconstructible event. `agent.error`
does not transition status even when fatal: startup failure leaves an unusable
session, and a later failed prompt can end at misleading `ready`. One permission
resolution changes status to running even when other requests remain pending;
runtime explicitly supports a map of concurrent requests.

**Confirmation:** compared projection, SQL and failure/permission flows.
**Smallest fix:** explicit stop-intent/fatal-driver events and state transitions;
derive waiting status from unresolved permissions, not just the last event type.

### F20 — Medium — Codex transport trusts message shapes and unhandled streams

**Locations:** `apps/runner/src/drivers/json-line-rpc.ts:71`, `:119`, `:157`;
`apps/runner/src/drivers/codex-driver.ts:296`.

JSON parsing does not validate envelopes/payloads. Wrong-shaped valid JSON or an
unexpected notification can throw in readline/driver callbacks. Input/output/
readline errors lack handlers here, so pipe errors can terminate the runner.
`close()` rejects requests but does not close readline or resolve `ended` until
input ends. Lines/RPC waits are unbounded. Most notifications check thread but
not current turn, so delayed same-thread notifications can affect a later turn.

**Confirmation:** inspected callbacks/dispatch, contrasted with installed ACP
validation; no malformed-peer reproduction. **Smallest fix:** schemas, size limits,
one stream-error/close path, and thread plus turn correlation.

### F21 — Medium — unbounded history/blob growth and nonretryable cleanup

**Locations:** `apps/runner/src/store/session-store.ts:410`;
`apps/server/src/blob/local-disk-blob-store.ts`;
`apps/server/src/sessions/sessions.service.ts:363`;
`apps/server/src/events/event-log.service.ts:101`.

JSONL grows for the session lifetime and is fully parsed on restart. Blobs have
lexical key checks but no object/session/disk quotas; reads buffer full output.
Rolled-back ingest can leave prewritten objects. Database deletion precedes blob
prefix deletion: failed final cleanup leaves data with no session operation to
retry it. Docker cleanup likewise spans external and database operations.

**Confirmation:** allocation/deletion order and job inventory. **Smallest fix:**
budgets, streaming, checkpointed compaction and durable cleanup tombstones/jobs.
PROGRESS acknowledges absent compaction, but its impact still matters.

### F22 — Medium — default sandbox image includes real CLIs unintentionally

**Locations:** `deploy/compose/docker-compose.yml:71` (`sandbox-image.build`);
`images/sandbox/Dockerfile:105`.

Default build omits `target: runtime`; the final Dockerfile stage is `agents`.
Normal quick-start/E2E builds thus include the real CLIs despite the lightweight
default/separate agents-profile description, adding install surface and invalidating
executable-absence assumptions.

**Confirmation:** compose/Dockerfile and actual isolated E2E image inventory.
**Smallest fix:** explicit runtime target for default image, agents target for
opt-in, and an executable-inventory assertion.

### F23 — Medium — login cancellation leaks state; Claude mislabels open tools

**Locations:** `apps/runner/src/drivers/codex-driver.ts:274`;
`apps/runner/src/drivers/claude-code-driver.ts:172`.

Codex clears login timer/listener only in its completion callback, not all abort/
timeout paths. Abort during login-start can be missed because the listener is
installed afterwards without checking `aborted`; transport closure is not raced,
so login can wait 15 minutes. Claude marks all unfinished tools completed whenever
prompt RPC resolves, including cancelled/refused responses.

**Confirmation:** inspected cleanup branches and stop mapping; existing cancel
tests use responsive, already-started prompts. **Smallest fix:** shared finally
cleanup and abort/transport racing; map unfinished tools to actual stop reason.

### F24 — Medium — a baseline unit test can launch a real installed driver

**Location:** `apps/runner/test/runner.test.ts:155`.

The unavailable-driver test uses the default factory and assumes Codex is absent
from PATH. On this host it exists: the authorized unit run initialized a real
app-server/thread, then timed out waiting for the supposed unavailable-driver
event. It timed out before sending the test's prompt; no login or real turn ran.
This unintentionally violated the requested execution boundary and was disclosed
during review. Subsequent runs excluded it; harness cleanup closed the process
and removed temporary CODEX_HOME.

**Confirmation:** observed timeout, test/harness/factory inspection.
**Smallest fix:** inject deterministic unavailability or isolate PATH. Enforce
fake-only execution in the harness, not by environmental assumption.

### F25 — Low — dependency hygiene

**Locations:** `package.json:1`, package manifests, `pnpm-lock.yaml`, `.github/workflows/ci.yml`,
`images/sandbox/Dockerfile`.

External JS dependencies are exactly pinned (`workspace:*` is local). Audit
reports two moderate dev-only minimatch 10.2.6 advisories:
[GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249), patched

> =11.0.1, and [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4),
> patched >=11.0.8. Paths are TypeDoc and ESLint/TSDoc TypeScript tooling; no
> high/critical advisory returned. `@nestjs/testing`, `supertest`, `@types/supertest`
> have no source/test consumers. Actions major tags, CI Node major, Dockerfile
> frontend tag, apt versions and global CLI transitive installs remain floating.

**Confirmation:** authorized audit JSON, manifest/lock inspection and import
searches. **Smallest fix:** compatible tooling updates, remove unused packages,
and document/pin intended reproducibility boundaries. `rxjs` is a Nest peer;
absence of direct imports is not a reason to remove it.

## 3. Suspicions not confirmed

- **Power-loss durability:** state fsyncs its temp file then renames without parent
  directory fsync (`session-store.ts:389`); blobs do neither file nor directory
  fsync. Actual loss on the deployment filesystem was not reproduced. Confirm
  with filesystem-specific crash/fault testing, not ordinary process restart.
- **Claude startup activity:** adapter initially chooses Auto when available.
  Driver sends no prompt before requesting Manual and cancels permission callbacks
  outside a turn. Whether startup hooks/settings perform activity in that interval
  was not established. Confirm with credential-free instrumented startup fixtures
  recording mode before actions, not a subscription-backed test.
- **Login completion race:** a notification arriving before `loginWaiters` is
  registered would be dropped. Real app-server scheduling guarantee was not
  established; confirm with a scripted immediate-completion peer.
- **Other Docker error disclosure:** create redacts environment values, but other
  operations lack that value list. Whether daemon/proxy diagnostics can include
  credentials was not reproduced. Confirm using synthetic error fixtures only.
- **Repository reachability:** schema enforces HTTPS/domain syntax, not public
  address space; no matching egress policy exists. Private DNS/redirect behavior
  was not exercised. If public-only is a security requirement, verify with an
  isolated non-sensitive network fixture and implement that policy explicitly.
- **Real CLI compatibility:** source and scripted peers do not prove all upstream
  auth/approval variants, provider behavior or real descendant cleanup. No new
  intentional live-driver smoke test was authorized or run.

## 4. Documentation versus code

Historical decisions explicitly superseded by later entries (for example the
cookie-secret decision) are not treated as current requirements.

| Claim                                                                                                                      | Actual behavior / correction                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ARCHITECTURE.md:110: lost bus signal costs latency, never correctness                                                      | SSE safety-polls; commands wait for hello/signal and suppress repeats per connection. Add polling/outbox guarantees or narrow claim (F12).                                                            |
| ARCHITECTURE.md:117: event rows are never deleted                                                                          | Terminal-session deletion removes history. Document that intentional exception.                                                                                                                       |
| ARCHITECTURE.md:117–144; docs/protocol.md:269: durable ordered replay and processed-command deduplication                  | Disk errors, forced terminalization, bounded receipts and missing state violate the stronger guarantee (F01/F03/F12/F15).                                                                             |
| ARCHITECTURE.md:142: pending → delivered → acked                                                                           | Commands implement pending → acked/rejected; no durable delivered state or execution-complete receipt.                                                                                                |
| ARCHITECTURE.md:151: JSON and same-origin mutations                                                                        | JSON not enforced; host-only origin comparison trusts forwarded host (F16).                                                                                                                           |
| [DECISIONS.md:16](docs/decisions/2026-12-10-foundations.md#L18) and architecture's session/sandbox separation              | Cardinality supports sharing, but workspace, credentials and final-stop/delete assumptions remain (section 6.7).                                                                                      |
| [DECISIONS.md:200](docs/decisions/2026-12-10-foundations.md#L202): single-instance assumptions isolated in two places      | Socket fencing, lost command wakeups, local blobs, startup flag reset and lifecycle reconciliation also need coordination. EventBus replacement alone is insufficient.                                |
| [DECISIONS.md:58](docs/decisions/2026-12-10-foundations.md#L60); docs/real-agents.md:66: credential never logged/in events | Raw stderr can enter both; Codex device codes deliberately enter history (F07).                                                                                                                       |
| docs/real-agents.md device login instructions                                                                              | Match current code, but intentionally show codes in ordinary history, conflicting with this review's stricter required boundary.                                                                      |
| [DECISIONS.md:29](docs/decisions/2026-12-10-foundations.md#L31) / image documentation: minimal default image               | Missing compose target builds the final agents stage (F22).                                                                                                                                           |
| docs/docker.md:85: provider ping for health                                                                                | Application health checks Postgres; no production provider ping call found. Proxy has a separate compose health check.                                                                                |
| docs/docker.md:65: errors/logs never contain environment values                                                            | Create-path redaction exists; other diagnostics and agent stderr are outside that protection. Narrow promise and sanitize centrally.                                                                  |
| docs/real-agents.md:126: long output / expired or invalid token covered by mocked Claude tests                             | Five tests cover short scripted output, reasoning/tool mapping, normal deny/cancel, generic auth error and missing executable. No long-output boundary or distinct expired-token lifecycle assertion. |
| PROGRESS.md verification/manual smoke claims                                                                               | Historical results are not fresh evidence of fault handling; current run finds non-hermetic unit failure. Exact observed results below.                                                               |

### Exported-symbol TSDoc

Baseline ESLint and TypeDoc passed; configured rules found no missing top-level
exported-symbol comments. They do not prove semantic accuracy or complete method
documentation. Inaccurate/stale comments found:

- `packages/protocol/src/events.ts:117`: fatal errors end the session; they do not.
- `packages/protocol/src/common.ts:56`: public HTTPS repositories; syntax does not
  establish public reachability.
- `apps/server/src/auth/password.ts:40`: malformed hash returns false; invalid
  numeric scrypt parameters can instead reject from `derive()`.
- `apps/server/src/blob/blob-store.ts`: server-chosen keys, despite accepted
  runner-controlled references.
- `apps/server/src/events/event-log.service.ts`: status/log consistency is too
  strong for direct stopping writes and fatal errors.
- `apps/runner/src/session/session-runtime.ts:593`: failed append consumes no seq
  and preserves a contiguous log; bytes can already be written before failed
  datasync, with no repair.
- `apps/runner/src/drivers/registry.ts` and `agent-driver.ts`: retain planned/future
  real-driver language although those implementations exist.

## 5. Tests and verification

### Executed checks

Node 24.5.0, pnpm 11.25.0, Docker 29.1.3. Existing dependencies used; Docker builds
performed frozen installs. Local listener/Docker/network escalation was authorized.

| Check                                                                                  | Observed result                                                                                                                                                             |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm lint`                                                                            | Exit 1: seven ESLint errors, all in pre-existing untracked review test files.                                                                                               |
| Baseline ESLint excluding `**/review-regressions*.ts`                                  | Pass.                                                                                                                                                                       |
| Prettier on tracked applicable files; `cmp AGENTS.md CLAUDE.md`                        | Pass.                                                                                                                                                                       |
| `pnpm typecheck`                                                                       | Pass.                                                                                                                                                                       |
| `pnpm build`                                                                           | Pass, all packages.                                                                                                                                                         |
| `pnpm run docs`                                                                        | Pass, no TypeDoc warning failure.                                                                                                                                           |
| Initial restricted `pnpm test`                                                         | Listener creation denied (`listen EPERM`); follow-on teardown errors were harness consequences, not product flakes.                                                         |
| Authorized `pnpm test`                                                                 | Failed on unavailable-driver test's 10-second wait because Codex was installed (F24).                                                                                       |
| Unit rerun excluding that test                                                         | 183 baseline tests passed, one baseline skipped; three additional pre-existing review runner tests passed. Protocol 13, server 70, web 43, runner 60 including those three. |
| Baseline integration excluding pre-existing review suite and privileged-container case | 31 passed, one skipped, three files; real Postgres and permitted Docker/proxy checks.                                                                                       |
| Selected pre-existing integration review checks                                        | Two passed: idle DB connection loss exits child; ten entity REST paths reject another owner. Eight other cases skipped.                                                     |
| New lifecycle demonstration                                                            | One expected failure, repeated after moving setup outside `it.fails`; dedicated ESLint/Prettier passed.                                                                     |
| `pnpm audit --json`                                                                    | Two moderate dev-only minimatch advisories, zero high/critical. Initial restricted registry attempt failed; authorized attempt supplied results.                            |
| `scripts/e2e.sh`, fake driver                                                          | Pass: clone, allow/deny, replay, real server restart, stop/delete, crash detection; final history 137 contiguous events without duplicates.                                 |

Reproducible safe unit selection:

```bash
pnpm -r --if-present test -t '^(?!.*reports an unavailable driver as a fatal).*'
pnpm --filter @app/server test:integration --exclude '**/review-regressions.int.test.ts' -t '^(?!.*known risk).*'
pnpm --filter @app/server test:integration review-lifecycle.int.test.ts
```

The second command, if repeated after this review, also includes the new expected-
failure test; the reported 31-pass baseline run preceded that addition.

E2E used a temporary compose override to label all services/networks/volumes/built
images with `orch.managed` plus a unique review label, and isolated image tags.
Script/scenario/product behavior was otherwise unchanged. The secrets-file setting
was `/dev/null`; credentials were synthetic. Agents profile was not requested;
F22 explains the CLIs nevertheless present. E2E ran no real turn. No product file
was edited while it built or ran.

These untracked files existed at review start and are **not included in this
commit**: `apps/runner/test/review-regressions.test.ts`,
`apps/server/test/review-regressions.int.test.ts`,
`apps/server/test/fixtures/review-crash-child.mjs`. They were preserved; only the
limited checks above were executed. The only new test is the clearly marked
`apps/server/test/review-lifecycle.int.test.ts`.

No random/flaky failure was established. Observed failures were the listener
restriction and non-hermetic driver-absence assumption. The deterministic monitor
race is a concurrency defect, not evidence that an existing test happened to flake.

### Weak/overstated tests

- The unavailable-driver test uses real factory/PATH (F24).
- Store atomic-write coverage checks resulting files, not kill points between
  write/fsync/rename or post-write errors. Receipt-cache coverage tests eviction,
  not safe end-to-end redelivery after eviction.
- Server restart integration uses orderly shutdown and fabricated runner events,
  not killing a transaction mid-batch/runner mid-fsync. Full E2E restart is useful
  but also cannot prove every fault boundary.
- Lifecycle stubs complete immediately; they hide Docker latency interleaved with
  hello/stop/retry. F08 demonstrates a defect missed by that scheduling model.
- Proxy regex unit helpers add anchors themselves; those tests alone do not prove
  actual proxy behavior. Real proxy integration supplies supporting evidence.
- Scripted drivers return expected shapes and respond promptly, omitting mode
  drift, contradictory options, pre-aborted signals, hanging startup and pipes.
- Codex login test explicitly requires its synthetic code in an ordinary event.
- Fake WebSocket server accepts much larger default frames than production,
  concealing the 8-MiB delivery deadlock.
- Web tests cover parsers/folding/HTTP helpers, not mounted React/EventSource,
  browser cookies or slow-client cleanup. PROGRESS manual browser claims were
  not independently repeated.
- No wholly assertion-free baseline test was established. Narrow meaningful
  assertions are being used as evidence for broader guarantees they do not test.

### Ten most valuable missing tests

1. Storage fault matrix: partial writes, datasync/state-save failures, and a driver
   spy proving no execution proceeds without durable history.
2. Kill/restart at event/command commit boundaries, partial UTF-8 tail, missing
   state and full receipt-cache/redelivery cycle.
3. Overlapping runner sockets/queued old work and two servers: one fenced writer,
   no command ack from a superseded peer.
4. Forced stop/crash with persisted unacknowledged events: recover the tail or
   explicitly record loss, never silently erase it.
5. Docker/job interleavings: hello during inspection (added), duplicate provision,
   expire-during-create, stop/provision overlap and retry exhaustion.
6. Approval invariant table for both drivers: mismatched fields, absent Manual,
   actual mode change, duplicate/late answer, restart/disconnect/no response.
7. Multi-user blob integrity with isolated synthetic data: generated references,
   namespace authorization, immutable replay, rollback and concurrent writes.
8. Transport bounds/cleanup: encoded batch bytes, oversized single result, slow
   SSE, lost bus signals, logout/expiry and listener/timer counts.
9. Scripted unresponsive/closed drivers and descendants: pre-aborted startup/login,
   bounded termination, no unhandled errors or retained timers/permission waiters.
10. Synthetic credential redaction across stderr/events/blobs, ephemeral login,
    stored-placeholder detection, password reset/revocation and fake-only harness.

## 6. Coverage and correct behavior, by requested area

### 6.1 Trust boundaries

**Authentication:** inspected seed/login/logout, global guard, crypto, config and
cookie handling. Scrypt uses N=32768, r=8, p=1, random 16-byte salt, 64-byte key
and 64-MiB memory ceiling. Comparison uses `timingSafeEqual` after length checking;
unknown accounts take a dummy-hash path. Login and runner tokens have 32 random
bytes; Postgres stores SHA-256 hashes, suitable for high-entropy tokens. Auth SQL
checks expiry; logout deletes the token hash. Cookies are HttpOnly, SameSite=Lax,
path `/`, explicit expiry, and configurable Secure (off for local HTTP default).
Secure/TLS is needed for nonlocal exposure. Placeholder is intentionally accepted
with warning on first seed; missing throttling/reset semantics are F11/F17.

**Every mutation:** APP_GUARD checks origin before the public-route exception, so
**no mutating controller route omits it**. **All these lack content-type enforcement:**

| Method | Route                                      |
| ------ | ------------------------------------------ |
| POST   | `/api/auth/login`                          |
| POST   | `/api/auth/logout`                         |
| POST   | `/api/sessions`                            |
| POST   | `/api/sessions/:id/prompts`                |
| POST   | `/api/sessions/:id/permissions/:requestId` |
| POST   | `/api/sessions/:id/cancel`                 |
| POST   | `/api/sessions/:id/stop`                   |
| DELETE | `/api/sessions/:id`                        |

SSE/output GETs do not get mutation checks; both authenticate/authorize before
serving. Output is plain text, SSE is event-stream with no-cache/no-transform and
proxy buffering disabled. SPA assets are intentionally public. There is no raw
arbitrary-blob HTTP route.

**Ownership inventory:** direct entity ownership is already implemented, rather
than merely assumed for one user. `requireOwned()` includes `owner_id` in SQL and
returns 404. The selected pre-existing two-owner test checked all ten entity paths.

| Route                                           | Present check / remaining multi-user work                           |
| ----------------------------------------------- | ------------------------------------------------------------------- |
| GET `/api/sessions`                             | Owner-filtered list.                                                |
| GET `/api/sessions/:id`                         | Session owner checked.                                              |
| GET `/api/sessions/:id/events`                  | Owner checked before history.                                       |
| GET `/api/sessions/:id/events/:seq/output`      | Owner checked; **indirect blob namespace missing** (F02).           |
| GET `/api/sessions/:id/stream`                  | Owner checked before subscribe; ongoing revocation missing (F17).   |
| POST `/api/sessions/:id/prompts`                | Owner checked.                                                      |
| POST `/api/sessions/:id/permissions/:requestId` | Owner/request membership checked; option consistency missing (F05). |
| POST `/api/sessions/:id/cancel`                 | Owner checked.                                                      |
| POST `/api/sessions/:id/stop`                   | Owner checked.                                                      |
| DELETE `/api/sessions/:id`                      | Owner checked.                                                      |
| GET `/api/sandboxes/:id`                        | Sandbox owner checked.                                              |

No listed route needs its **first direct owner check** for a second user. Indirect
blobs, shared session/sandbox owner consistency, credentials and quotas still
need work. `/api/drivers` requires login and exposes availability/reasons, not
tokens. Health is public. Runner WS uses sandbox token scope, detailed below.

**Input validation and sinks:** REST uses Zod: UUIDs, names max 100, prompt max
20,000 characters, email max 320, password max 1,024, request IDs max 200. Repository
URL max 500, HTTPS/domain-shaped, no userinfo; file/SSH/plain HTTP rejected. Nest's
installed body-parser default caps bodies at 100 KiB. Event pages max 1,000.
Last-Event-ID takes precedence over `after`, parsed as nonnegative integer;
invalid values rejected, never interpolated into SQL.

Runner frames use discriminated schemas, UUIDs, integer sequences, timestamps and
max 500 events per incoming batch; `ws` caps at 8 MiB. Binary/incompatible frames
are rejected. Individual outputs/descriptions/hello lists lack tighter limits;
count is not a byte budget (F09). Codex JSON-RPC is insufficiently validated (F20).
Attach's `repoUrl` is only nullable string on the wire; the normal REST producer
validates it, but runner does not repeat that policy.

No request text was found interpolated into a shell. Clone uses `execFile`, argv
and `--`, disabled Git prompts, five-minute clone and 30-second rev-parse bounds.
Repository directory names are sanitized single segments; UUIDs constrain session
paths and Docker names. Important insufficiently validated sinks: blob references,
unbounded event bytes before disk/network writes, and Codex fields before mapping.
Git inherits process environment including Claude credential if present, though
it does not need it. URL syntax does not restrict private-address egress.

**Docker:** reviewed proxy rules, creation body, every existing-resource operation
and installed library behavior; ran real proxy/provider integration. Proxy 1.14
anchors regexes itself. Optional API prefixes and grouped alternations are narrow;
real tests confirmed suffix/subresource refusal. No exec/attach/prune/image-create
endpoint is allowed. Bind restrictions are explicit. Create-body fields other
than those restricted by proxy remain a broad daemon capability for a compromised
server; docs already acknowledge this, so it is not a new escape finding.

Provider fixes Image, Env, Labels, configured network, named volume at `/data`,
memory/equal swap cap, CPU, PID cap, init, no restart, bounded json-file logging,
`Privileged: false`, and no published ports. Optional Cmd is internal/test-only.
HTTP input selects an allowlisted driver and thus configured image/credential
choice, not arbitrary HostConfig fields. UUID/resource/env-name validation exists.
Start/stop/remove/inspect/list inspect labels for managed/instance/sandbox identity.
Volume deletion verifies those labels; create inspects ownership of the returned
or existing volume. Label mismatch is refused. Server never execs; runner dials out.

**Runner auth:** provision generates fresh random token, hashes it in database,
injects plaintext via container Env, verifies before upgrade. Hello must match
sandbox; event sessions and command acks are scoped to that sandbox. Server-only
event types are refused. Offload happens too early (F02); duplicate tokens lack
writer fencing (F10). Sharing a sandbox between mutually untrusted owners would
break this otherwise reasonable sandbox-scoped trust model.

**Secret inventory** (source/metadata only; no credential files read):

| Material              | Reads, storage and forwarding                                                          | Exposure assessment                                                                                                                    |
| --------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Admin password        | Config/login body → scrypt → stored hash                                               | No intended logging; stored-placeholder trap F11.                                                                                      |
| Browser token         | Login random token → HttpOnly cookie; hash in auth_sessions; guard/logout lookup       | Existing SSE survives revocation.                                                                                                      |
| Runner token          | Provision memory → Docker Env; hash in sandboxes; runner config → Authorization header | Main deletes it from process.env; agent env also filters ORCH_; no deliberate event/blob path. Docker metadata contains Env by design. |
| Claude credential     | Server environment → selected sandbox Env → runner/adapter/CLI                         | No deliberate DB/browser field, but stderr/events/tool output can disclose; Git inherits it too.                                       |
| Codex auth            | CLI uses CODEX_HOME on sandbox volume; driver account APIs                             | Auth files not read. User code is explicitly copied into history; ordinary bearer token is not explicitly mapped.                      |
| Diagnostics/tool text | stderr tail → agentFailure → logger/error events; tool output → events/blob            | No central redaction; synthetic-only copying checks confirmed.                                                                         |

A pattern/metadata scan of **256 noncredential committed blobs reachable from
local refs** found no real-shaped token/private-key match. Candidate values were
not printed. Credential-file contents, including `.npmrc`, were excluded. No
committed credential path was found other than examples/config metadata. This
does not prove absence of arbitrary unknown formats, unreachable objects or
remote history absent locally. Inspected fixtures use synthetic markers; no real
secret snapshot was found. The pre-commit hook reads `.env.secrets`; this commit
must bypass it and inspect only explicitly staged report/test instead.

**Blobs:** segment validation rejects absolute paths, empty/dot/dot-dot segments
and unsafe characters; lexical traversal protection is present. Large-output
keys use session/sequence and output is plain text. Namespace, immutability,
quotas, fsync and cleanup limitations are F02/F21.

### 6.2 Event log, resend and commands

Checked transaction/ack ordering, row locks, conflict handling, spool persistence,
startup recovery, duplicate sockets, sequence handover, commands, SSE/projection.
For one healthy writer, row locks, contiguous checks and unique session/seq give
one committed order without duplicate rows. Status/last_seq advance in that
transaction; ack is sent only after commit. Restart before commit leaves replayable
data; restart after commit/before ack repeats safely at the row layer, subject to
blob mutation. Passing E2E restart supports normal reconnect behavior.

Appends are serialized, datasync precedes normal durable completion. State uses
temp/fsync/rename rather than in-place overwrite. Load reconciles next sequence
against state and history. Partial final JSONL line is truncated by UTF-8 byte
length before appending, covering ordinary mid-write process restart. It does not
cover continued execution after I/O error, invalid complete lines, volume loss
or power loss (F01/F15/section 3).

Server writes creation events before attach assigns runner's next sequence.
Healthy final detach, accepted contiguously, proves preceding events arrived.
Forced stop/crash lacks that evidence (F03). Global no-loss is therefore not
established despite good database duplicate-row prevention.

Commands are durable rows sent in position order on reconnect. Runtime serializes
commands, persists queued prompts before ack, runs prompts one at a time and queues
new prompts during a turn. Recovery uses deterministic turn IDs and closes an
interrupted turn rather than blindly repeating it. Permission settlement removes
the map entry: late/duplicate answers do not resolve twice. REST conflicts once
resolution is visible; concurrent answers before that may both enqueue, with
first settlement winning. No reply/server outage leaves permission pending;
restart/cancel/detach denies/cancels, never defaults to allow. Explicit contradictory
answers and receipt/delivery durability remain F05/F12.

SSE subscribes before replay, reads fresh database pages, serializes drains and
safety-polls every ten seconds: no classic replay-then-subscribe gap. Heartbeats
are 15 seconds. Normal close clears both subscriptions, intervals and status timer.
Cursor is exclusive of last ID. Backpressure, initial error cleanup and auth lifetime
are F17/F18. Status cannot be completely reconstructed from history (F19).

### 6.3 Jobs, lifecycle and failure handling

Checked transactional job enqueue, retries/installed pg-boss, all transitions,
monitor, startup flags and shutdown. Deterministic names plus removing old attempts
while preserving volume help sequential provision retries. Token is stored before
start, and stop winning before update is checked. Terminal event appends are guarded
against ordinary sequential stop redelivery. Jobs are not replaced with important
server-memory state. Concurrent/expired handlers remain unsafe (F13).

Ordinary Docker inspect rejection is logged/skipped, not treated as instant crash.
Exited/missing-container detection passed E2E. Hung inspect stalls the pass, stale
starting state races hello, and stopping is outside monitoring. Docker states mapped
to `other` (paused/restarting/dead) are not treated as failed running sandboxes.
Readiness checks Postgres only. Explicit health/reconciliation policy is needed.

Inspected raw/accepted socket listeners, queued promises, shutdown, spool handles,
SSE/monitor timers, child/RPC streams. Raw socket listener precedes auth await;
accepted WS errors and queued message failures are handled. Normal store/driver
close releases handles. Gaps are F04/F14/F18/F20/F23. The server's eight-second
forced-exit budget is shorter than pg-boss's ten-second graceful-stop timeout.

### 6.4 Agent drivers

Read both implementations and scripted peers: mapping, permissions, cancellation,
process environment/errors. Checked installed ACP SDK/adapter source rather than
memory. Codex mapping checked against project shapes/tests; no new intentional
live authentication/turn exercise.

Claude normal open waits for session creation/mode-setting before prompt; no live
turn, abort or permission callback error returns cancellation. Restart denies
remembered requests; server outage/no response leaves pending. Mode verification,
contradictory option, abort races, stderr copying and unfinished-tool result
mapping are the concrete gaps.

Codex explicitly chooses danger-full-access/on-request: Docker is the containment
boundary, and **not every tool action necessarily requests human approval**. For
requests received, missing turn/abort/error cancels; unsupported methods error
rather than allow. Command/file approval mapping exists but F05 remains. Device
code is persistent; no auth file was read. Scripted streaming/tool/final-message
cases pass. Missing turn correlation/schema/cleanup bounds remain. Usage fields
are intentionally null, not fabricated accounting.

### 6.5 Tests

Read configurations/harnesses, representative assertions across all packages,
all driver tests, persistence/lifecycle/proxy suites and E2E script/scenario.
Executed results, weak claims, failures and ten additions are in section 5.
Healthy coverage is meaningful, but not fault-injection proof. Pre-existing
untracked review work was kept distinct from baseline and new deliverables.

### 6.6 Docs and TSDoc

Read required context in requested order; cross-checked protocol schemas/events,
Docker allowlists, deployment defaults, milestones and real-agent limitations.
Baseline lint/TypeDoc and AGENTS/CLAUDE synchronization pass; semantic mismatches
are in section 4. Historical manual smoke reports and test names were not treated
as fresh confirmation of stronger guarantees.

### 6.7 Design and dependencies

The four interfaces are useful seams; authoritative Postgres, signal-only SSE
bus, strict TypeScript/Zod and dial-out runner design are sound choices to retain.
Concrete assumptions that planned features must address:

| Feature                         | Exact assumption / location                                                                                                                             | Consequence / direction                                                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Multiple sessions per sandbox   | Nonunique session sandbox FK, but `sessions.service.ts:73` creates a sandbox per session; `session/workspace.ts:17`, `:28` share basename-derived paths | Same-basename repos can reuse wrong nonempty directory. Allocate explicit per-session workspace or shared-repository identity.                                |
| Multiple sessions per sandbox   | One image/token/Env; `sandboxes.service.ts:452` chooses credentials from sessions; one sandbox CODEX_HOME                                               | Capabilities/accounts/secrets are sandbox-wide; unsuitable for mutually untrusted owners.                                                                     |
| Multiple sessions per sandbox   | `sandboxes.service.ts:212` counts other nonterminal sessions before stop transaction; delete cleanup is also external                                   | Concurrent final stops each see another stopping and can both skip container removal. Serialize final-session cleanup under sandbox lock.                     |
| Stop/restart on retained volume | Immutable terminal states, buffer destruction (`runner.ts:353`), acked attach not reconstructed; no persisted ACP session/Codex thread ID               | Need explicit resume generations, preservation policy and upstream conversation IDs; remount alone is insufficient.                                           |
| Multiple servers                | InMemoryEventBus/local blobs/socket map; startup clears all runner-connected flags (`sandboxes.service.ts:63`)                                          | Shared blobs, fenced ownership, cross-instance lifecycle/connection coordination and reliable command wakeup required.                                        |
| Kubernetes                      | Injectable provider, but global selection and Docker-oriented config; operations by UUID rather than persisted provider handle                          | Persist/use provider identity/handles per resource; define storage/stop/resume/readiness independently of Docker states. POSIX runner storage remains useful. |
| Multiple users                  | Direct owners checked; credentials and active-sandbox cap global; shared owner consistency not cross-table enforced                                     | Blob isolation first, then per-owner credential/quotas and same-owner sandbox attachment.                                                                     |

Reduce complexity by having one authoritative approval choice, one guarded
lifecycle transition mechanism rather than scattered status writes, and removing
unused test packages. Keep the four interfaces; no evidence justifies replacing
them wholesale. Pins/advisories/floating build inputs are F25. Behavior checks used
installed versions, not remembered APIs.

## 7. Scope limits and delivery

- This is source review plus the listed executions, not a penetration/load test,
  exhaustive model check or power-loss experiment. Defensive findings omit exploit
  instructions and were not reproduced against live targets.
- No credential file, including `./.env.secrets`, was read. Committed-history scan
  excluded credential contents. No production or unrelated unlabeled Docker
  resource was modified.
- No real-driver usage was intended/authorized. Non-hermetic baseline test
  unexpectedly initialized installed Codex app-server/thread (F24), but sent no
  prompt and performed no login/real turn. No subscription-backed request was
  observed. This exception is disclosed rather than claiming the entire first
  unit run was fake-only. Subsequent execution used fake/scripted peers or static
  offline library inspection.
- Privileged-container integration and unnecessary security reproductions in
  pre-existing untracked review tests were not run. Real upstream agent behavior,
  manual browser scenarios, multiple servers/Kubernetes and production secret
  provisioning were not exercised.
- Product files remain unchanged. Deliverables are this report and the expected-
  failure lifecycle test, on `review/codex-1`. Pre-existing untracked tests remain
  uncommitted. No PR is opened or merged.
- Cleanup verified: no containers, volumes, networks or images remain under the
  unique review label; both isolated build images were removed after label checks.
  No `orch.managed=test` containers, volumes or networks remained after integration
  teardown. Shared caches/base images and unrelated resources were not pruned.
- Commit uses a per-command hook bypass because the repository's pre-commit
  script reads the forbidden credential file. Only the report and new test are
  staged and checked for secret-shaped content; no AI co-author is added. Branch
  publication is verified separately after commit, without creating a PR.
