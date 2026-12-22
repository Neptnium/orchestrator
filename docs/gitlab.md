# Git host: GitLab

How the server talks to GitLab (gitlab.com or a self-managed instance): as
one GitLab user, through an OAuth application an admin registers, with
credentials for sandboxes that are each limited to one project. The
contracts (connections, routes, flows, the merge request mapping) are in
[protocol.md](protocol.md), "Source control"; this page says how to connect
GitLab and how the server uses it. See also [github.md](github.md): GitLab
plugs into the same `GitHostProvider` interface, and the rules on
credentials, pull requests and their sync are the same unless this page says
otherwise.

**Status.** Built in the server (G2) and tested against a fake GitLab
(`apps/server/test/fake-gitlab.ts`), never against a real one: registering
and authorizing an application, the tokens and their refresh, the check,
the GitLab `GitHostProvider` (merge requests, checks from the head
pipeline, reviews, sandbox tokens) and the revocation of sandbox tokens
(`apps/server/src/gitlab/`). The git credential route, the merge request
sync and opening choose their connection through the source control
registry, so they serve GitLab repositories. The web app's settings page is
G3. The facts about GitLab below come from its documentation (December
2026); what that documentation leaves open is listed in "Not covered yet".

## Connect GitLab from the app

1. **Create an OAuth application on GitLab.** On the user who will act for
   the server: avatar, Edit profile, Applications, "Add new application"
   (`gitLabApplicationsUrl`, `/-/user_settings/applications`). A group's
   applications (group, Settings, Applications) or an instance-wide one
   (Admin area, Applications, self-managed only) work too.
   - **Name**: anything, for example the server's name.
   - **Redirect URI**: shown on the settings page (`SourceControlOptions.gitlab.redirectUri`),
     `https://YOUR-HOST/api/source-control/gitlab/callback`. It must match
     exactly what the server sends, so set `ORCH_PUBLIC_ORIGIN` behind a
     reverse proxy.
   - **Confidential**: yes (the server keeps the secret).
   - **Scopes**: `api` (`GITLAB_OAUTH_SCOPES`); also `admin_mode` for push
     through External bots (`GITLAB_EXTERNAL_BOT_OAUTH_SCOPES`, below). An
     application with more scopes works too; the server asks for what it
     needs.
2. **Register it.** Settings, Source control, Connect GitLab:
   - the GitLab URL (default `https://gitlab.com`), the Application ID and
     the Secret. The secret is write-only: the server seals it and never
     shows it again.
   - On a GitLab other than gitlab.com, optionally **Allow workers to push
     (External bots)** (`pushThroughExternalBots`). The user who authorizes
     must then be an administrator; see "Credentials for sandboxes".
3. **Authorize.** The browser goes to GitLab, which asks the signed-in
   GitLab user to authorize the application, then comes back: the
   connection is "connected" and shows that user.

**What the server needs for it.** `ORCH_ENVIRONMENT_KEY` (secrets are sealed
with it; without it nothing is stored; apps/server/README.md, "Encryption
key") and a public origin GitLab can send
the browser back to. GitLab does not need to reach the server: the
redirects go through the browser, and the server polls.

**What a connection declares.** Provider `gitlab` and VCS `git`
([protocol.md](protocol.md), "Providers, VCS and capabilities"), with these
capabilities:

- `repository_fetch`, `branches`, `change_requests` (merge requests),
  `checks` and `reviews`;
- `repository_push` only when GitLab confines push credentials to the
  project, as verified at the connection's check (see "Credentials for
  sandboxes"). Otherwise it lists the limitation `push_not_confined` (or
  `admin_required`);
- not `webhooks` yet. Its server
  side is a `GitHostProvider` like GitHub's, wrapped as the connection's
  `SourceControlProvider`.

**Which user.** The connection acts as the user who authorized, and reaches
what that user reaches. Sandbox credentials are project deploy tokens the
user creates, which GitLab only allows a **Maintainer or Owner** of the
project:
use an account that is a Maintainer of the projects the server works on (a
dedicated service account is best; its own projects then stay out of
reach). One GitLab connection per GitLab URL.

**Removing.** "Remove" in the settings takes the connection out of use at
once: no new credential, no sync. The server keeps its sealed authorization
only until every deploy token and project access token it handed to a
sandbox is revoked (the revocation jobs keep running and are retried) or past
its date. Then it revokes the grant (`POST /oauth/revoke`) and deletes the
secrets ([protocol.md](protocol.md), "Removing a connection"). The OAuth
application stays on GitLab: delete it there, which also deletes every
grant and token it issued.

## What the server stores

One row per connection: the base URL, the application id, the user (id,
username, name, page), the granted scopes, and sealed in Postgres
([protocol.md](protocol.md), "Secrets at rest"), one secret each so the
redactor learns each value: the application secret (`application_secret`),
the access token (`access_token`), the refresh token (`refresh_token`), and
the access token's expiry with the redirect URI of the grant (`oauth_grant`;
GitLab's refresh repeats that URI, and a refresh in the background has no
request to derive it from). Nothing of it is stored elsewhere; every server
instance reads the row, and keeps at most the current access token in
memory, which a restart loses at no cost.

**Tokens.** GitLab's access tokens last two hours (7,200 s by default; a
self-managed admin can change it). The server refreshes one with less than
five minutes left, or after a 401, under a lock of the connection's row:
GitLab invalidates the old access and refresh tokens when it answers a
refresh, so two refreshes with the same token would cut the connection. A
refused refresh puts the connection in `error` (`authorization_revoked`):
the admin authorizes again. Authorization uses PKCE (`S256`) on top of the
secret.

## Calls

Every call is `Authorization: Bearer <access token>` on `<baseUrl>/api/v4`,
for the project named by its URL-encoded path (`group%2Fsub%2Fproject`) until
the server knows its numeric id (stable across renames and moves).

| Operation                   | GitLab call                                                                                                                                          |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getRepository`             | `GET /projects/:id`: `id`, `path_with_namespace`, `default_branch`, `visibility`, `archived`, `http_url_to_repo`, `web_url`                          |
| `getBranch`                 | `GET /projects/:id/repository/branches/:branch` (404: null)                                                                                          |
| `findPullRequestsByHead`    | `GET /projects/:id/merge_requests?source_branch=&state=opened` (same project only)                                                                   |
| `getPullRequest`            | `GET /projects/:id/merge_requests/:iid`                                                                                                              |
| `createPullRequest`         | `POST /projects/:id/merge_requests` (a draft: title prefixed `Draft: `)                                                                              |
| `listPullRequestCommits`    | `GET /projects/:id/merge_requests/:iid/commits`                                                                                                      |
| `mergePullRequest`          | `PUT /projects/:id/merge_requests/:iid/merge` with `sha` and `squash` (Developer or more), after `readMergeMethods`; see "Merging" below             |
| `readMergeMethods`          | `GET /projects/:id`: `merge_method` and `squash_option`                                                                                              |
| `listPullRequestChecks`     | the `checksSource` of `getPullRequest`, the head pipeline: `…/commits/:sha/statuses?pipeline_id=` (17.9+) or `…/pipelines/:id/jobs` and trigger jobs |
| `getCombinedStatus`         | nothing to ask: GitLab's statuses all come through `listCheckRuns`; an empty `pending` list                                                          |
| `listReviews`               | `GET /projects/:id/merge_requests/:iid/reviewers` and `…/approvals`                                                                                  |
| `listReviewComments`        | `GET /projects/:id/merge_requests/:iid/discussions` (diff notes)                                                                                     |
| `issueRepositoryCredential` | deploy tokens to read; project access tokens to push, under a confinement; below                                                                     |
| connection check            | `GET /user`                                                                                                                                          |

How their answers become a `PullRequestDetail` (states, checks from
pipelines, reviews from reviewers and approvals, mergeability from
`detailed_merge_status`): [protocol.md](protocol.md), "Merge requests on
GitLab", with the functions of `packages/protocol/src/merge-requests.ts`.

**Failures** are `GitHostError`s, as for GitHub: 401 (after one refresh)
`unauthorized`; 403 `forbidden`; 404 `not_found`; 409 (an open merge
request exists) and other 4xx `validation`; 429 `rate_limited`, with
`retryAt` from `Retry-After` or `RateLimit-Reset`; 5xx `server`; no answer
`transport` or `timeout`. Timeouts, retries of `GET` and redirects that stay
inside the API follow the GitHub client's rules (github.md, "Client
behaviour").

## Credentials for sandboxes

What GitLab offers, and what the server uses, is in
[protocol.md](protocol.md), "Repository credentials on GitLab". The rule:
a sandbox only gets a credential that GitLab itself confines to the
session's checkout, for reads too.

Run `glab` from the checkout you want to inspect, or pass `-R <group>/<project>`
from the workspace root of a session with several repositories (without it,
the command lists the checkouts). `glab mr create` opens the session's merge
request through the app, as `orch-pr` does, and `glab mr update` changes its
title, description or draft state (the `Draft:` prefix of the title), for the
session's own merge request only; `glab mr merge` points to `orch-merge`, and
other writes are refused. A public project no connection serves opens in the
session's views without a credential, read-only (its issue without comments,
its merge request without the file list), on gitlab.com and the hosts of the
installation's connections. See [protocol.md](protocol.md), "Provider CLIs in
the sandbox".

The wrapper can authenticate
read-only API commands when the connection can already issue a confined
project access token for that repository. It requests a Reporter token with
`read_api` and `read_repository` and supplies it to that invocation only.
Where GitLab refuses project access tokens or the connection supports only
deploy tokens, `glab` is installed and managed API authentication is
unavailable. The connection keeps its existing OAuth scopes and role, and
Git over HTTPS uses the existing credentials in either case.

- **`fetch`:** a **deploy token** of the project, `read_repository`, one per
  answer. It works on every tier, gitlab.com Free included. A deploy token
  has permissions on its project only. The API accepts a timestamp, so GitLab
  enforces the one-hour expiry itself. [Deploy tokens API](https://docs.gitlab.com/api/deploy_tokens/)
- **`push`:** a **project access token** (`write_repository`, Developer),
  only under a confinement verified at the connection's check. Such a
  token's bot is an internal user, which can clone every Internal project of
  its instance, so without a confinement the token would reach beyond the
  session's project. The two confinements:
  - **On gitlab.com,** which has no Internal visibility. Project access
    tokens there need Premium or Ultimate. In a Free namespace, GitLab's
    refusal makes the server fall back to read for that project (below).
  - **On any other GitLab, with "Allow workers to push (External bots)",**
    and a connection authorized by an administrator with the `admin_mode`
    scope. For each new token, the server marks its bot user External and
    checks that it stuck before handing the token out. An External user
    reaches only the projects it is a member of. This means the server holds
    an administrator's token: use it only if that is acceptable.
- **Without a confinement,** workers fetch only. Their push request is
  answered with read access, GitLab refuses the push, and the settings page
  says "Workers cannot push to this GitLab".
- **A refused push token:** GitLab refusing a project access token is
  answered with a deploy token for that same request, so a worker, which
  asks `push` even to clone, keeps reading the project.
  - **Recorded for the project:** only a refusal that shows the project
    cannot get push tokens (`forbidden` or `not_found`: a Free namespace, a
    user who is not a Maintainer). For an hour its push requests then get
    read access without asking GitLab, and the project shows "Workers cannot
    push to this project".
  - **Not recorded:** a refusal of that one request (`validation`, such as a
    trial namespace's one token already held by another worker), and an
    External flag that does not stick, which triggers a connection check
    instead.
  - **An outage** is not a refusal.
- **Revocation:** the server schedules a revocation job at the announced
  expiry. Session end or deletion, sandbox sleep, ownership transfer, loss
  of project access and connection removal schedule immediate revocation
  in the same transaction. An issuance already in flight is withheld and
  its token goes to the same queue. Postgres stores a hash, the provider
  token ID and expiry. The job retries, serializes with token rotation and
  audits the settlement. A push request after the
  revocation gets a fresh token; one before it rotates the session's token.
  A 404 to the revocation counts only when the server then sees the project
  but not the token (or sees it revoked). A user who lost the project gets
  the same 404, and the token may still work, so the revocation stays
  pending, and the connection keeps its grant for it, until it is confirmed
  or the token's provider expiry passes. The OAuth credentials used for these
  calls stay on the server.

**What this does not give**, compared with GitHub:

- **No push on a self-managed or Dedicated GitLab without the External bots
  opt-in.** Workers of such a GitLab can read and change their workspace
  but cannot push their branch, so they open no merge request themselves.
  Someone pushes the branch, and the server then follows its merge request.
  A read-write deploy key per session (confined to its project, every tier)
  would close this without an admin token; it needs SSH in the runner. See
  [protocol.md](protocol.md), "Repository credentials on GitLab".
- **No push in gitlab.com Free namespaces:** there are no project access
  tokens there. The worker still clones and fetches: GitLab's refusal of the
  push token is answered with a deploy token. The refusal is remembered for
  that project for an hour and shown on it ("push_refused").
- **Provider-enforced push expiry.** Project access tokens take a UTC expiry
  date. The job enforces the advertised one-hour cutoff through revocation.
  If the server cannot reach GitLab or loses permission to revoke the token,
  GitLab's own cutoff is at most about 26 hours from issuance.
  [Project access tokens API](https://docs.gitlab.com/api/project_access_tokens/)
- **A Maintainer must connect:** both token kinds need the Maintainer or
  Owner role on the project.
- **Bot users:** each pushing session leaves a bot member on the project,
  which GitLab deletes 30 days after its last token stopped working.

## Merge requests

The sync, its schedule, its failures and the session automation are the
ones of [github.md](github.md), "Pull request sync", with these
differences:

- **No webhook yet: polling.** A GitLab connection does not declare
  `webhooks`. GitLab webhooks are per project (Maintainer) or per group
  (Premium); a later change can have the server create a
  project webhook (`X-Gitlab-Token`, a secret per connection) when it first
  follows a merge request of the project.
- **No free reads.** GitLab's REST API has no general conditional requests,
  so each read costs its requests within the user's rate limit. The stored
  copy is compared by content, so an unchanged answer still writes nothing
  and publishes no signal.
- **Resolved threads are known**: "Automatically fix review comments" sends
  only comments of unresolved discussions.
- **Not counted**: lines added and removed (GitLab does not say), and
  changed files beyond 1,000.

## Secrets

The application secret, the access and refresh tokens and every sandbox
token are registered with the server's redactor when GitLab returns them and
when the server opens them, like a GitHub App's. By format too, after a
restart: GitLab prefixes deploy tokens with `gldt-`, application secrets
with `gloas-`, and personal and project access tokens with `glpat-` (an
admin of a self-managed GitLab can change that one). OAuth access and refresh
tokens have no documented prefix: they are redacted by value only, and they
never leave the server.

## Tests

No test calls gitlab.com. A fake GitLab in the style of
`apps/server/test/fake-github.ts` (in-process, `node:` modules only):
`/oauth/authorize` is the browser's, so the fake implements `/oauth/token`
(the PKCE check, codes valid once, refresh tokens that rotate and die when
reused), `/oauth/revoke`, `/api/v4/user`, projects, branches, merge
requests, pipelines and their jobs, commit statuses (with and without the
`pipeline_id` filter, by version), reviewers, approvals, discussions, the
deploy token and project access token endpoints (date-only expiry,
rotation, revocation), and the admin user endpoints (`is_admin`, `external`),
with scripted faults and rate limits.

## Merging

The merge button, approved merge requests and the agent's `orch-merge` use
`mergePullRequest` ([github.md](github.md), "Merging pull requests", for the
rules both hosts share: only the expected head, never retried).

- **What the owner must change.** Nothing: the connection's user merges,
  with the `api` scope the connection already has. That user needs the
  Developer role or more on the project, and whatever the project's merge
  rules ask of a merger (protected branch "Allowed to merge").
- **Methods.** GitLab merges with the project's merge method; only squashing
  is chosen per merge. `readMergeMethods` reads both: `squash` unless the
  squash option is `never`; `merge` for the merge methods `merge` and
  `rebase_merge` (both make a merge commit) and `rebase` for `ff` (linear
  history), unless the squash option is `always`. A method outside that list
  is refused before GitLab is asked (`method_not_allowed`).
- **Approvals to merge.** GitLab's approvals name no commit, so they never
  count toward the policy's "approvals to merge" (protocol.md), and GitLab
  names a commit's author by name and email, never by account
  (`readCommitAuthor` answers null); a built-in review that approved the head
  counts as one. So a GitLab project that needs
  1 approval merges from the app after a built-in approval, and one that
  needs more cannot merge from the app (merge it on GitLab); the refusal says
  that GitLab approvals cannot count.
- **Agent merges when approvals to merge are asked for.** GitLab's approvals
  and reviewer states name no commit, so the server cannot tell whether an
  approval covers the head it would merge (GitLab may keep approvals across
  pushes, depending on the project's settings). They never count; a
  built-in review that approved the head does, and the refusal says so. A reviewer whose current state is "requested changes"
  blocks the agent's merge.

| GitLab answered                                                   | Refusal         |
| ----------------------------------------------------------------- | --------------- |
| 409, the SHA does not match the head of the source branch         | `head_moved`    |
| 405, 406 (not mergeable: draft, closed, pipeline, approvals), 422 | `not_mergeable` |
| 403                                                               | `forbidden`     |

## Not covered yet

- Not run against a real GitLab (see Status). What GitLab's documentation
  says, and what stays to check before relying on it:
  - **OAuth tokens on the project access token endpoints.** The API docs
    say of creating one: "You must use a personal access token with this
    endpoint. You cannot authenticate with a project access token", and
    describe rotating one with a personal access token too; the REST
    authentication page accepts OAuth 2.0 tokens on the API without listing
    exceptions. Nothing settles it, so the server tries, as the contracts
    define: GitLab's refusal (a 403, or a 401 that survives a refresh while
    the same OAuth token still reads `GET /user`) is a refusal for the
    project (`forbidden`). That push request is answered with a deploy
    token, and the refusal is recorded for an hour. If GitLab refuses OAuth
    there everywhere, workers of every project fetch only, as on a
    self-managed GitLab without a confinement.
  - **The deploy token endpoints** name no token type either, only the
    Maintainer or Owner role.
  - **External on a project bot.** The Users API documents `external` for
    administrators and says nothing about bot users. The server marks each
    new bot and reads the flag back before handing out the token; a flag
    that does not stick revokes the token and answers read access, as
    specified. If it never sticks, each push request of such a GitLab
    creates and revokes a token (bounded by the credential rate limit of
    each session).
  - **`admin_mode` in an OAuth authorization.** The OAuth provider page
    lists the scope; the token scopes page says it is available to personal
    tokens. Without it, the check finds no admin rights in use and declares
    `admin_required`.
  - **Rotation.** The docs say rotating revokes the previous token at once,
    keeps the bot user, and that rotating a token that was already revoked
    answers 401 and revokes every active token of its family. The server
    therefore rotates only a token it has not revoked, one issuance of a
    session at a time, and creates a new token when GitLab refuses a
    rotation.
  - that a project deploy token cannot clone another project, an Internal
    one included (the docs say its "permissions apply only to the project",
    and a deploy token is not a user);
  - that gitlab.com has no Internal projects left from before;
  - approvals carry `approved_at` (`GET …/approvals`, documented); the
    reviewer states other than `unreviewed` and `reviewed` appear in no
    example of the docs. A review without a time is dated when the server
    first sees it in its state.
- Webhooks (polling only), a GitLab under a relative URL root, and several
  GitLab connections on one GitLab URL.
- Pushing from sandboxes on a self-managed or Dedicated GitLab without an
  administrator's connection, and in gitlab.com Free namespaces (see
  "Credentials for sandboxes").
- Group or instance-wide "trusted" applications that skip the authorization
  page work as any application; nothing uses that.

## Markdown of issues and merge requests

GitLab bodies are drawn by the same renderer as GitHub's
([markdown.md](markdown.md)). What a GitLab body loses:

- **Images stay links.** The application loads images from GitHub's image
  hosts only (its Content-Security-Policy lists them and is not built from
  configuration), and a GitLab upload (`/uploads/...`) needs the reader's
  GitLab session anyway.
- **References are linked by rule**, not from GitLab's own rendering: `#12`
  to the issue, `!12` to the merge request, `group/project#12` and
  `group/project!12` likewise. Commits, `@mentions`, labels (`~bug`),
  milestones (`%1`), snippets (`$1`) and epics (`&1`) stay text.
- **GitLab's own syntax** is not drawn: `[[_TOC_]]`, `{+ +}` and `{- -}`
  inline diffs, multi-line block quotes (`>>>`), front matter, PlantUML and
  Kroki diagrams, and `:::` alerts. Mermaid, maths, footnotes, task lists,
  tables and emoji are common to both and are drawn.
