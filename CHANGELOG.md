# Changelog

## v0.1.0

### Features

- **release** version the product, publish install bundles and document upgrades (W11)
- **ops** back up data and recover runner sessions (E17) (#121)
- **runner** secure runner channels with internal TLS (W4) (#122)
- add project MCP servers (W3) (#123)
- **web** organizations, members, invitations and role-aware UI (E1c) (#114)
- **server** organizations, access enforcement and repository grants (E1b) (#115)
- add personal access tokens and outgoing webhooks (W2) (#118)
- **server** route model gateway traffic through regional providers (E20) (#119)
- **server** several servers: Redis EventBus, S3 BlobStore, routing to the runner's server (E7) (#104)
- single sign-on with OpenID Connect (E5) (#113)
- **orchestrator** keep a permanent project conversation (E21) (#111)
- event-triggered automations (E9) (#110)
- **sandbox** support custom project images (E19) (#109)
- **issues** start sessions from issue trackers (E16) (#108)
- **notifications** deliver Slack and Teams alerts and Slack approvals (E11) (#112)
- audit log of security-relevant actions, admin API, export, retention and page (E6) (#100)
- **server** discover database migrations from files (#117)
- **sandbox** restricted network egress through an egress proxy (E4) (#99)
- **deploy** add Helm chart and Compose installer (W1) (#116)
- **server** add Kubernetes sandbox provider (E10) (#107)
- agent accounts page, Claude and Codex credentials per user (Q2) (#103)
- **server** Prometheus metrics, OpenTelemetry traces, liveness and readiness probes (E8) (#102)
- explain how to set a missing encryption key (QF1) (#97)
- **server** model gateway, API keys never enter the sandbox (E3) (#101)
- **protocol** organizations, roles, authorization matrix and invitations (E1a) (#96)
- **server** GitLab as a source control provider: OAuth, merge requests, sandbox tokens (G2) (#92)
- **web** source control settings page, connect GitHub and GitLab (G3) (#91)
- **server** one-click GitHub App and source control connections (G1) (#94)
- **attachments** follow-ups: Claude session inline budget, staged file reuse, delete route (QW4) (#90)
- **server** cap the rate of live browser frames per stream (QW5) (#89)
- **protocol** source control providers, connect GitHub and GitLab from the app (G0) (#87)
- **agents** deliver the agent credential to the agent process only (S9) (#85)
- **server** scope runner tokens and bind them to a sandbox generation (S8) (#86)
- **server** schedule automations and store session artifacts (O1) (#69)
- **attachments** deliver prompt files to agents (#79)
- **server** implement project settings (M1) (#70)
- **server** wire notification producers (#74)
- **browser** stream sandbox Chromium to session viewers (#63)
- **web** project settings modal (General, Agents, Scripts, Environment, Cues) (#65)
- **runner** run project scripts and command cues with project environment (#71)
- **runner** artifact command and automation prompts (#68)
- **server** GitHub pull request sync, automation behaviours and webhook (#49)
- **web** automations and artifacts pages in the sidebar (#66)
- **web** orchestrator home, chat and messages in worker chats (#55)
- **protocol** project settings, scripts, environment, cues, automations and artifacts (#61)
- **web** show the sandbox browser live (#56)
- **server** orchestrator agent of a project (home, tools, waiting workers) (#58)
- **runner** orchestrator agent commands and stream redaction (#57)
- **runner** reviewer side of built-in reviews (checkout, submit_review) (#50)
- **protocol** orchestrator agent tools and live browser contracts (#37)
- **server** short-lived git credentials for sandboxes and pull request creation (#47)
- **web** Info panel with pull request, commits, controls, activity and usage (#45)
- **server** run built-in pull request reviews (#42)
- **web** notification centre and web push (#41)
- **runner** session branch, git credential helper, push detection and PR request (#38)
- **server** add notifications and web push (#35)
- **web** Review panel with review loop, latest review and history (#44)
- **server** serve account usage reports (#40)
- **runner** emit rich timeline events and stop background tasks (#31)
- **auth** first-run setup creates the first admin with a one-time token (#34)
- **server** projects, session metadata, board and project stream (#18)
- **web** Files panel with workspace tree, filter, git marks and file preview (#30)
- **protocol** git credentials, pull requests, review and notification contracts (#27)
- **web** project board with live columns, cards, search and a phone layout (#33)
- **web** projects in the sidebar with live sessions, hover card, pin/archive, project and task dialogs (#26)
- **web** V2 composer, model and approval pickers, prompt queue and attachments (#25)
- **web** rich session timeline: tool groups, plan, files changed, tasks, turn durations (#24)
- **workspace** serve the runner's workspace tree, file previews and git state (#23)
- **composer** runner and server composer controls: models, approval modes, queue, cancel, attachments (#15)
- **web** V2 shell, session page, create dialog, login and phone layouts (#20)
- **server** GitHub App client, single-repository tokens and a fake GitHub server (#13)
- **web** V2 design foundations (tokens, fonts, primitives, gallery, screenshots) (#10)
- **protocol** rich timeline, workspace RPC, usage and attachment download contracts (#16)
- **protocol** projects, session metadata, board and composer contracts (#8)
- **runner** Claude Code (ACP) and Codex (app-server) drivers, agents image, real-agent check
- per-session driver choice, agents image and Claude token passthrough to sandboxes
- **deploy** docker compose stack, server image and end-to-end script (M6)
- **server** entry point with the Docker provider; document the proxy model (M4)
- **runner** sandbox runner with on-disk event buffer, resend protocol and fake agent driver (M3)
- **web** React PWA with login, session list and live session view (M5)
- **server** core API, event log, runner gateway, SSE with resume and jobs (M2)
- **images** sandbox image
- **server** docker sandbox provider
- **protocol** session events, runner messages, commands and REST schemas (M1)

### Fixes

- **audit** cover merge train mutations and organization roles (AF1) (#126)
- **server** coordinate background services across replicas (AF2) (#124)
- orchestrator home agent from project settings; fake orchestrator flow waits for approval (B1) (#88)
- F19 follow-ups: driver_failed banner, pending stop, reviewer stop reason (QW1) (#82)
- **server** stable ci_failed dedupe key and automation firing receipt pruning (QW3) (#83)
- **runner** find a review's merge base by deepening, without unshallowing (#84)
- **server** cap what one sandbox can make the server store (SEC-09) (#80)
- **commands** persist receipts and retry pending delivery (#72)
- **server** bound attachments per user and delete the ones nothing uses (SEC-08) (#76)
- **sessions** project status and activity from event history (F19) (#73)
- **server** isolate reported model catalogs by owner (SEC-07) (#75)
- **runner** start no git auto-maintenance from the runner's git commands (#77)
- **server** bound session history pages and ingestion (#62)
- **server** bound runner frames in the gateway, close runner links with their sandbox (#64)
- **server** harden Docker sandboxes and runner authentication (#60)
- **server** login limits per address and HTTP security headers (#59)
- **web** keep the phone composer reachable, and other composer findings (#52)
- **web** accessibility of overlays, forms, board, notifications and touch targets (#54)
- **web** Stop task action and live announcements in the timeline (#51)
- **web** a plan step of an ended turn is no longer drawn as in progress (#48)
- **runner** bound event buffers and retry blob cleanup (F21) (#21)
- **runner** do not report an empty model catalog before the driver knows its options (#32)
- **runner** Codex login abort and Claude tool state on cancel (F23) (#29)
- **runner** replay from disk under socket backpressure (F09 rest) (#19)
- **runner** bound agent shutdown and clean up process groups (F14) (#9)
- **server** apply backpressure to SSE replay and live frames (F18) (#17)
- **e2e** label every resource, use run-specific image tags, clean teardown (#12)
- **server** throttle login and revalidate SSE sessions (F17) (#7)
- **runner** validate Codex JSON-RPC transport (F20) (#6)
- **server** fence sandbox jobs and recover cleanup (F13) (#5)
- **deps** pin tooling and image dependencies (F25) (#4)
- **server** harden HTTP mutations (F16) (#3)
- first code review findings F01–F11, F22, F24 (#1)
- **runner** start Claude Code sessions in manual permission mode
- harden runner upgrade sockets, extend TypeDoc, link full tool output, complete docs (M7)
- untrack agent worktrees, ignore .claude, satisfy lint in server tests

### Refactoring

- **web** discover feature registrations and fixtures (#36)

### Documentation

- qualify five more claims in the run report (#95)
- log batch 6 and run report (#81)
- log batch 5 (decisions, merged PRs) (#67)
- log batch 4 (decisions, merged PRs) (#53)
- log batch 3 (decisions, merged PRs, known limitations) (#43)
- log batch 2 (decisions, merged PRs, known limitations) (#22)
- log batch 1 (decisions, merged PRs, known limitations) (#11)
- add V2 design (#2)
- morning report
- real agents guide, M8 decisions and status
- record M5 status
- record runner decisions and M3 status

### Tests

- stabilize pull request migration and GitLab registration tests (X18) (#120)
- **server** stop the login throttle and slow sync waits flaking pull-requests.int (X16) (#105)
- **runner** warm Chromium up before the real-browser tests (X14) (#93)
- **server** make pull request rate-limit recovery deterministic (#78)
- **e2e** update browser smoke for the projects sidebar and rich turns (#39)
- make git and Docker timeout checks deterministic (#46)
- **e2e** cover web session flows in Chromium (#28)
- **runner** fix the F01 command-record flake (duplicate prompt after a reload) (#14)

### CI

- shard integration tests three ways and skip code jobs for docs-only PRs (X15b) (#106)
- run integration tests in a parallel job behind a check gate (X15) (#98)

### Maintenance

- add .dockerignore that excludes secrets and build output
- **server** package skeleton and SandboxProvider interface
- repository skeleton with workspace, lint, tests, docs drafts (M0)
