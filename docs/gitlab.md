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

**Status.** Specified, not built yet: the server implements it next (G2),
the web app its settings page (G3). The facts about GitLab below come from
its documentation (December 2026); the points nobody has checked against a
real GitLab are listed in "Not covered yet".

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
with it; without it nothing is stored) and a public origin GitLab can send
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
([protocol.md](protocol.md), "Secrets at rest"): the application secret, the
access token, the refresh token, and the access token's expiry. Nothing of
it is cached elsewhere; every server instance reads the row.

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
session's project, for reads too.

- **`fetch`:** a **deploy token** of the project, `read_repository`, one per
  answer. It works on every tier, gitlab.com Free included. A deploy token
  is not a user: its permissions apply only to its project.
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
- **Revocation:** each answer says `expiresAt` one hour ahead, and the
  server revokes every token at that time (a job scheduled when it is
  issued), and every token of a session when the session ends. GitLab's own
  expiry is a date (00:00 UTC) and only a backstop. A push request after the
  revocation gets a fresh token; one before it rotates the session's token.
  A 404 to the revocation counts only when the server then sees the project
  but not the token (or sees it revoked). A user who lost the project gets
  the same 404, and the token may still work, so the revocation stays
  pending, and the connection keeps its grant for it, until it is confirmed
  or the token's date passes.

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
- **Expiry is a day, not an hour.** If every revocation attempt fails, a
  token lives until its date: at most about 26 hours.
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

## Not covered yet

- Not built (see Status), and not run against a real GitLab. To check
  before relying on it:
  - that GitLab accepts an OAuth token with `api` to create and delete
    deploy tokens, and to create, rotate and delete project access tokens.
    Its docs say the project access token endpoint wants a personal access
    token. If it refuses an OAuth token, push has no path through this
    connection: each push request is answered with a deploy token, and the
    refusal is recorded;
  - that a project deploy token cannot clone another project, an Internal
    one included (the docs say its "permissions apply only to the project",
    and a deploy token is not a user);
  - that marking a project bot External sticks, and confines it;
  - that gitlab.com has no Internal projects left from before;
  - what an `expires_at` of tomorrow means exactly;
  - whether approvals carry `approved_at`, and the reviewer states on the
    GitLab versions in use.
- Webhooks (polling only), a GitLab under a relative URL root, and several
  GitLab connections on one GitLab URL.
- Pushing from sandboxes on a self-managed or Dedicated GitLab without an
  administrator's connection, and in gitlab.com Free namespaces (see
  "Credentials for sandboxes").
- Group or instance-wide "trusted" applications that skip the authorization
  page work as any application; nothing uses that.
