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
   - **Scopes**: `api` only (`GITLAB_OAUTH_SCOPES`). An application with
     more scopes works too; the server asks for `api`.
2. **Register it.** Settings, Source control, Connect GitLab: the GitLab URL
   (default `https://gitlab.com`), the Application ID and the Secret. The
   secret is write-only: the server seals it and never shows it again.
3. **Authorize.** The browser goes to GitLab, which asks the signed-in
   GitLab user to authorize the application, then comes back: the
   connection is "connected" and shows that user.

**What the server needs for it.** `ORCH_ENVIRONMENT_KEY` (secrets are sealed
with it; without it nothing is stored) and a public origin GitLab can send
the browser back to. GitLab does not need to reach the server: the
redirects go through the browser, and the server polls.

**What a connection declares.** Provider `gitlab`, VCS `git`, and the
capabilities `repository_fetch`, `branches`, `change_requests` (merge
requests), `checks` and `reviews`; not `repository_push` (sandboxes cannot
push to GitLab, see "Credentials for sandboxes") and not `webhooks` yet
([protocol.md](protocol.md), "Providers, VCS and capabilities"). Its server
side is a `GitHostProvider` like GitHub's, wrapped as the connection's
`SourceControlProvider`.

**Which user.** The connection acts as the user who authorized, and reaches
what that user reaches. Sandbox credentials are project deploy tokens the
user creates, which GitLab only allows a **Maintainer or Owner** of the
project:
use an account that is a Maintainer of the projects the server works on (a
dedicated service account is best; its own projects then stay out of
reach). One GitLab connection per GitLab URL.

**Removing.** "Remove" in the settings revokes the connection's tokens
(`POST /oauth/revoke`) and deletes its secrets. The OAuth application stays
on GitLab: delete it there, which also deletes every grant and token it
issued.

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

| Operation                   | GitLab call                                                                                                                 |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `getRepository`             | `GET /projects/:id`: `id`, `path_with_namespace`, `default_branch`, `visibility`, `archived`, `http_url_to_repo`, `web_url` |
| `getBranch`                 | `GET /projects/:id/repository/branches/:branch` (404: null)                                                                 |
| `findPullRequestsByHead`    | `GET /projects/:id/merge_requests?source_branch=&state=opened` (same project only)                                          |
| `getPullRequest`            | `GET /projects/:id/merge_requests/:iid`                                                                                     |
| `createPullRequest`         | `POST /projects/:id/merge_requests` (a draft: title prefixed `Draft: `)                                                     |
| `listPullRequestCommits`    | `GET /projects/:id/merge_requests/:iid/commits`                                                                             |
| `listCheckRuns`             | `GET /projects/:id/repository/commits/:sha/statuses` (the head pipeline's commit)                                           |
| `getCombinedStatus`         | nothing to ask: GitLab's statuses all come through `listCheckRuns`; an empty `pending` list                                 |
| `listReviews`               | `GET /projects/:id/merge_requests/:iid/reviewers` and `…/approvals`                                                         |
| `listReviewComments`        | `GET /projects/:id/merge_requests/:iid/discussions` (diff notes)                                                            |
| `issueRepositoryCredential` | deploy tokens, read only, below                                                                                             |
| connection check            | `GET /user`                                                                                                                 |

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

- `fetch`: a **deploy token** of the project, `read_repository`, one per
  answer. Every tier, gitlab.com Free included. A deploy token is not a
  user: its permissions apply only to its project.
- `push`: **none**. The credential that could push over HTTPS, a project
  access token, belongs to a bot that GitLab treats as an internal user: it
  can clone every Internal project of the instance, not only the session's.
  So a GitLab connection does not declare `repository_push`, and a worker's
  `push` request is answered with read access: it clones and fetches, and
  its push is refused.
- Each answer says `expiresAt` one hour ahead; the server revokes the token
  itself after that (and every token of a session when it ends), since
  GitLab's expiry is a date (00:00 UTC).

**What this does not give**, compared with GitHub:

- **No push from sandboxes.** Workers of a GitLab project can read and
  change their workspace but cannot push their branch, so they open no merge
  request themselves: someone pushes the branch, and the server then follows
  its merge request. Closing this needs a write credential GitLab confines
  to the project. The candidate is a read-write deploy key per session
  (confined to the project it is enabled on, every tier), which needs SSH in
  the runner; see [protocol.md](protocol.md), "Push later".
- **Expiry is a day, not an hour.** GitLab ends a token at a UTC midnight.
  The one-hour lifetime depends on the server revoking the token; if every
  revocation attempt fails, the token lives until its date, at most about 26
  hours: read-only, one project.
- **A Maintainer must connect.** Deploy tokens need the Maintainer or Owner
  role on the project.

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
with `gloas-`, and personal and project access tokens (which the server does
not issue, but an agent may print) with `glpat-` (an admin of a self-managed
GitLab can change that one). OAuth access and refresh
tokens have no documented prefix: they are redacted by value only, and they
never leave the server.

## Tests

No test calls gitlab.com. A fake GitLab in the style of
`apps/server/test/fake-github.ts` (in-process, `node:` modules only):
`/oauth/authorize` is the browser's, so the fake implements `/oauth/token`
(the PKCE check, codes valid once, refresh tokens that rotate and die when
reused), `/oauth/revoke`, `/api/v4/user`, projects, branches, merge
requests, commit statuses, reviewers, approvals, discussions, and the deploy
token endpoints (with their date-only expiry), with scripted faults and rate
limits.

## Not covered yet

- Not built (see Status), and not run against a real GitLab. To check
  before relying on it: that GitLab accepts an OAuth token with `api` to
  create and delete deploy tokens; that a project deploy token cannot clone
  another project, an Internal one included (GitLab's docs say its
  "permissions apply only to the project", and a deploy token is not a
  user); what an `expires_at` of tomorrow means exactly; whether approvals
  carry `approved_at`; the reviewer states on the GitLab versions in use.
- Webhooks (polling only), a GitLab under a relative URL root, and several
  GitLab connections on one GitLab URL.
- Pushing from sandboxes, on any GitLab (see "Credentials for sandboxes").
- Group or instance-wide "trusted" applications that skip the authorization
  page work as any application; nothing uses that.
