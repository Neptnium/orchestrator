# Git host: GitHub

How the server talks to GitHub: as GitHub Apps, with short-lived tokens that
are each limited to one repository. Code: `apps/server/src/git-host/` (the
`GitHostProvider` interface the rest of the server depends on) and
`apps/server/src/github/` (the GitHub implementation). See also
ARCHITECTURE.md, "Security model", [protocol.md](protocol.md), "Source
control" (providers, connections and their routes), and [gitlab.md](gitlab.md).

**Status.** The server issues short-lived credentials for sandboxes, opens pull
requests from sessions, and follows linked pull requests, through GitHub Apps:
the ones connected from the app (the one-click flow below) and the one the
environment variables configure. Postgres holds the connections (their
secrets sealed), the pull request state, checks, reviews and mergeability used
by the session automation and board. The settings page that drives the
one-click flow is the web app's ([protocol.md](protocol.md), "Source control").

## Without GitHub

Everything below is optional. A server without a connection and without the
variables starts and works as before: no repository has a git host, and every
operation fails with a `GitHostError` of kind `not_configured`.

## Connect GitHub from the app

The way to connect GitHub: one click creates a GitHub App with exactly the
permissions the server needs, then GitHub's own page installs it.

1. **Settings, Source control, Connect GitHub.** Choose github.com or the URL of
   a GitHub Enterprise Server, then the account that will own the App: yours,
   or an organisation you own. The name is optional (a random one is
   proposed; GitHub App names are unique and at most 34 characters).
2. **Create GitHub App.** The browser takes you to GitHub with the App
   described in advance (a "manifest"): its name, its pages on this server,
   its permissions and events. It goes through a page of the server
   (`/api/source-control/github/manifest/form`) that posts the manifest to
   GitHub, under a policy that lets it post to that GitHub only. Check the
   name and click "Create GitHub App".
3. **Back on the server.** GitHub sends you back with a one-time code; the
   server exchanges it for the App's id, private key, client secret and
   webhook secret, stores the secrets encrypted, and takes you straight to
   the App's installation page.
4. **Install.** Choose the account and **selected repositories**: the server
   can only ever reach the repositories the installation includes. GitHub
   sends you back to the settings page, where the connection is "connected"
   and lists its installations. Add or remove repositories on GitHub at any
   time; the server follows (GitHub calls the setup URL again and sends an
   `installation_repositories` event).

**What the server needs for it.**

- `ORCH_ENVIRONMENT_KEY` (apps/server/README.md, "Encryption key"): the
  App's secrets are sealed with it. Without it the button explains why it is
  disabled, and nothing is created on GitHub.
- The URLs given to GitHub are on the server's public origin:
  `ORCH_PUBLIC_ORIGIN` when it is set (behind a reverse proxy, set it to the
  browser-facing `https` origin), else the origin the browser used.
- Local mode applies to `localhost`, names ending in `.localhost`, and
  literal loopback, private or link-local addresses. The manifest omits the
  webhook and its event subscriptions, including for local `https` origins.
  GitHub still redirects the browser to the configured origin to complete
  creation and installation.
- In local mode the server polls open pull requests linked to sessions for PR
  and CI state every 60 seconds. A public `https` origin still receives
  webhooks.

**What the App gets.** The permissions of "Least privilege" below and
nothing more (`GITHUB_APP_PERMISSIONS`):

| Permission      | Level          | Used for                                                 |
| --------------- | -------------- | -------------------------------------------------------- |
| Metadata        | Read           | Always granted by GitHub. Repository lookup.             |
| Contents        | Read and write | Credentials for clone, fetch and push; merging.          |
| Pull requests   | Read and write | Open and merge pull requests; read reviews and comments. |
| Checks          | Read           | Check runs of a commit.                                  |
| Commit statuses | Read           | Combined status of a commit.                             |

Not asked: Actions and Workflows. Nothing else in the server uses them, and
a sandbox's token carries `contents` alone, so a worker cannot push a change
to `.github/workflows` either way. Merging a pull request that changes
`.github/workflows/*` is the one exception: GitHub then also requires
`Workflows: write` ("Merging pull requests" below). Events: pull requests, pull request
reviews, review comments and review threads, check runs, check suites,
statuses, pushes and issues (`GITHUB_APP_EVENTS`), each covered by one of these
permissions; GitHub adds installation events to every App.

**Several Apps.** Connect one App per account or organisation, or per GitHub
Enterprise Server. The App that serves a repository is the one installed on
that repository itself (all repositories of its owner, or this one among
the selected). The server keeps each installation's selected repositories
for this. Between two such Apps, the one connected from the app comes before
the environment's. When GitHub says the App is not installed on the
repository, the next App on the same host is tried ([protocol.md](protocol.md),
"Which connection serves a repository"). So adding an App on a few
repositories leaves the others to the App that already served them.

**What a connection declares.** A GitHub connection is a source control
connection of provider `github` and VCS `git`, with every capability
(fetch and push credentials, branches, change requests, checks, reviews,
webhooks), but `webhooks` only when GitHub gave the App a webhook secret. An
installation token is bound to the repository it names, so GitHub declares
`repository_push`
([protocol.md](protocol.md), "Providers, VCS and capabilities"). The
server's `GitHubGitHostProvider` is its git implementation ("The server
side: `SourceControlProvider` and `GitHostProvider`").

**Removing.** "Remove" in the settings takes the connection out of use at
once and queues revocation of its sandbox tokens. Connection cleanup deletes
its secrets once those tokens have settled or expired. The App itself and
its installations remain on GitHub.

## Alternative: environment variables

An App created by hand and configured with `ORCH_GITHUB_*` variables keeps
working. At its first start with an encryption key (`ORCH_ENVIRONMENT_KEY`),
the server imports it: the App becomes a stored connection in **Settings →
Source control**, like one connected from the app, with its private key and
webhook secret sealed in Postgres.

- The connection keeps its id, so its repository grants, the projects and
  the pull requests that use it are unchanged. Its webhook address stays
  `POST /api/webhooks/github`: nothing to change on GitHub.
- The server logs one warning that says so, and records an audit event. From
  then on the `ORCH_GITHUB_*` variables are ignored: remove them from your
  environment when you like. If your environment also sets
  `ORCH_GIT_HOST=github`, remove it with them: left alone, that selector
  no longer stops the server, but each start logs that the GitHub App
  variables are not valid. The
  server never edits your files. While the variables are still set, each
  start logs that they are ignored.
- The imported connection can be checked and removed in the settings like
  any other. It still does not count in the limit of connections. Removing it does not bring the variables back into use: connect
  the App again from the app if you need it.

The import is skipped, and the variables keep working as a read-only
connection, in two cases. The server says which at each start:

- there is no `ORCH_ENVIRONMENT_KEY`, so nothing can be sealed;
- `ORCH_GITHUB_API_URL` is not the API address a connection uses for
  `ORCH_GITHUB_HOST` (`https://api.github.com` for `github.com`,
  `https://HOST/api/v3` for a GitHub Enterprise Server), for example behind
  a proxy.

While it is served from the variables, the App is the fallback when it and a
connection made in the app both serve a repository
([protocol.md](protocol.md), "The environment's GitHub App"). Once imported
it is ordered like any other connection.

### Create the GitHub App by hand

1. On GitHub: Settings, Developer settings, GitHub Apps, New GitHub App.
2. Repository permissions. Grant what you want the server to be able to do;
   a call that needs a permission the App lacks fails on its own, the others
   keep working.

   | Permission      | Level          | Used for                                       |
   | --------------- | -------------- | ---------------------------------------------- |
   | Metadata        | Read           | Always granted by GitHub. Repository lookup.   |
   | Contents        | Read and write | Credentials for clone, fetch and push.         |
   | Pull requests   | Read and write | Open pull requests; read reviews and comments. |
   | Issues          | Read and write | Read issues and post PR status comments.       |
   | Checks          | Read           | Check runs of a commit.                        |
   | Commit statuses | Read           | Combined status of a commit.                   |
   | Actions         | Read           | Not used by the server today.                  |
   | Workflows       | Write          | Merging a PR that changes a workflow file.     |

3. Generate a private key (a `.pem` file is downloaded) and note the App id.
4. Install the App on the account, on **selected repositories**: the server
   can only ever reach repositories the installation includes.

### Configuration

Set `ORCH_ENVIRONMENT_KEY` to enable sandbox credentials, including with an
App configured through environment variables. The server uses this key to
seal each bearer needed for revocation. A sandbox credential request made
without a current encryption key returns `not_configured`.

| Variable                           | Meaning                                                                                                                                                                          |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORCH_GIT_HOST`                    | `github` or `none`: whether the environment configures an App. Default: `github` when the App id or key is set, otherwise `none`. Connections made from the app work either way. |
| `ORCH_GITHUB_APP_ID`               | App id (or client id). Required for GitHub.                                                                                                                                      |
| `ORCH_GITHUB_APP_PRIVATE_KEY`      | The private key, PEM text. Newlines may be written as `\n` to keep it on one line.                                                                                               |
| `ORCH_GITHUB_APP_PRIVATE_KEY_FILE` | Path of the `.pem` file, instead of the variable above. Set one of the two, not both.                                                                                            |
| `ORCH_GITHUB_API_URL`              | REST API base URL. Default `https://api.github.com`; GitHub Enterprise Server: `https://HOST/api/v3`.                                                                            |
| `ORCH_GITHUB_HOST`                 | Host of repository URLs (`https://HOST/owner/name`). Default `github.com`, or the host of the API URL when that is not github.com's.                                             |
| `ORCH_GITHUB_WEBHOOK_SECRET`       | Secret that signs webhook deliveries, 16 characters or more. Optional. Without it the server polls.                                                                              |

The server refuses to start when the configuration is incomplete or the key
does not parse; the message names the variable and never quotes its value.
With `ORCH_GIT_HOST=none` the GitHub variables are ignored, valid or not:
none of them is checked unless GitHub is selected. A plain `http://`
API URL is accepted (tests use it) with a warning in the logs: tokens would
travel in clear text.

`ORCH_GITHUB_HOST` decides which repositories are this App's: only a URL
`https://<that host>/<owner>/<name>` (with or without `.git`) designates one
(`GitHostProvider.repositoryOf`). No subdomain, no other port, no other
scheme. This is a security boundary, not a convenience: git sends a
credential to the host of the URL it asked about, so a session whose
repository is `https://elsewhere.example/acme/widgets` must never be given a
GitHub token for `acme/widgets`. A connection made from the app follows the
same rule with the host of its base URL (`selectSourceControlConnection`). For a
session whose repository no App's host matches, the server has no git host:
no credential, no pull request, and the session works as it does without
GitHub.

**With compose**, put these variables in the secrets file (`.env.secrets`,
see [Secrets file](install.md#secrets-file)), not in `.env`: the
secrets file is loaded into the server container as it is, and the key and
the webhook secret must not live anywhere else. A key on one line:

```bash
ORCH_GITHUB_APP_ID=123456
ORCH_GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----\n"
```

## How a call is authenticated

1. **App JWT.** RS256, signed with the private key (`node:crypto`), `iss` =
   App id, `iat` one minute in the past, `exp` nine minutes ahead (GitHub
   accepts ten; the margin covers a clock that is off by a minute either
   way). A JWT is signed for each request that needs one and never stored.
   It only opens two endpoints: finding the installation of a repository and
   creating a token.
2. **Installation.** `GET /repos/{owner}/{repo}/installation`. A 404 means
   the App is not installed on that repository (`not_found`). The answer
   lists what the account granted the App; a permission the request needs
   and the installation lacks ends the call there, as `forbidden`, before a
   token is asked. (Without that list, GitHub's own refusal of the token
   request is reported, as `validation`.)
3. **Installation access token.**
   `POST /app/installations/{id}/access_tokens` with `repositories: [name]`
   and the `permissions` of the caller. The server never asks without both:
   GitHub would then grant every repository and every permission of the
   installation.
4. **Check.** The answer must name exactly that repository and exactly those
   permissions (plus the `metadata: read` GitHub always adds). A broader
   token is refused with a `server` error and never handed out.

Tokens last one hour on GitHub. The tokens of the calls the server makes
itself are cached in server memory per repository and permission set, reused
until five minutes before they expire, then replaced. The cache holds
nothing that cannot be issued again: after a restart the next request asks
GitHub. Postgres never sees a token.

A token that leaves the server is asked `exclusive`
(`RepositoryCredentialRequest.exclusive`): the cache is neither read nor
filled, and the request does not join one already in flight, so no two
callers ever receive the same token. That is how sandboxes get theirs.

The cache is looked up by name, but GitHub binds a token to a repository id,
and the two can come apart: a repository is renamed and another one takes its
name within the hour. So before a cached token is handed out by
`issueRepositoryCredential`, GitHub is asked, with that token, which
repository the name designates now (`GET /repos/{owner}/{repo}`, a free 304
when nothing changed). Another id, a 404 or a rejected token leads to a new
token; a check that cannot be made (network, rate limit) fails the request.

The calls the server makes itself are not checked beforehand: GitHub refuses
a token on a repository it was not issued for, so a stale token can only be
answered "not found". When that happens the server runs the same check. If
the name designates another repository, the stale tokens are dropped and the
call runs once more with a new one. If it does not, the answer is reported as
it is (the object really is missing). If the check itself fails, its error is
reported: a "not found" that nobody could confirm must not be read as
"deleted".

### Least privilege

Each operation uses a token for the repository it is about and the single
permission it needs:

| Operation                                         | Token permission                                                                                   |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `getRepository`                                   | `metadata: read`                                                                                   |
| `getBranch`                                       | `contents: read`                                                                                   |
| `getPullRequest`, `findPullRequestsByHead`        | `pull_requests: read`                                                                              |
| `listPullRequestCommits`, `listReviews`, comments | `pull_requests: read`                                                                              |
| `createPullRequest`                               | `pull_requests: write`                                                                             |
| `mergePullRequest`, `readMergeMethods`            | `contents: write` and `pull_requests: write` (and `workflows: write`, see "Merging pull requests") |
| Search and read issues                            | `issues: read`                                                                                     |
| Create or edit an issue status comment            | `issues: write`                                                                                    |
| `listCheckRuns`                                   | `checks: read`                                                                                     |
| `getCombinedStatus`                               | `statuses: read`                                                                                   |
| `issueRepositoryCredential`                       | what the caller names                                                                              |

`issueRepositoryCredential` is the one operation that returns a token, for a
consumer outside the server (a sandbox running git). The caller names the
repository and the permissions: `contents: read` to clone and fetch,
`contents: write` to push. Git uses the token as the HTTPS password with the
username `x-access-token`.

`getBranch` answers null for a branch that is not on GitHub (nothing was
pushed to it), and fails with `not_found` only when the App cannot see the
repository: GitHub answers 404 to both, and the two mean different things to
whoever asked for a pull request.

## Credentials for sandboxes

A private repository checkout needs an App installed on that repository and
an organization repository grant covering the App and repository. Connecting
an App does not create that grant. See [Repository grants](protocol.md#repository-grants)
for the instance admin's grant routes. Project sessions can use HTTPS clone
URLs with or without `.git`.

A runner asks `POST /api/runner/sessions/:id/git-credential` when git needs
a credential (the wire contract is in [protocol.md](protocol.md), "Git
credentials"). Code: `apps/server/src/git-credentials/`. Every rule is
enforced by the server; a runner is not trusted to apply any of them.

1. **Who.** Only a runner token opens the route (a login cookie does not).
   The session must be attached to the sandbox of that token. Another
   sandbox's session, an unknown one and a malformed id get the same answer.
2. **Which repository.** The server reads it from the session's repository
   snapshot, or its saved primary URL for an older session. The runner's URL
   is used for comparison, and another host or path
   is refused and audited. Reviewers and orchestrators follow the same
   rule. A project-less session can clone a public repository without
   managed credentials. A connection must serve the project's URL.

3. **Which access.** Git transport credentials have one permission, on the
   repository's content: read to fetch and write to push, for a worker
   session that has a branch. The server checks the returned permissions
   before handing the token to the runner. When GitHub refuses the write token (an
   installation without write access to contents), the same request is
   answered with a read token, and the refusal is remembered for the
   repository for an hour (`isPushRefusalActive`). A worker, which asks for
   write access even to clone, keeps reading the repository
   ([protocol.md](protocol.md), "Git credentials", "Errors").
4. **One token per request.** Each answer is a new token, asked `exclusive`.
   Two sandboxes of the same repository never hold the same one, and the
   server never answers a request with a token it issued before. A token
   one sandbox leaked or lost says nothing about the others, and revoking it
   on GitHub cuts nobody else off.
5. **How often.** Each session can request at most 10 credentials per
   repository and connection in any 10 minutes (`GIT_CREDENTIAL_RATE_LIMIT`),
   and one `fresh` credential for each operation per minute. A refused request
   costs GitHub nothing and answers `rate_limited`
   with the time to ask again. A runner keeps a credential for its hour, so
   it asks a few times an hour; the limit leaves room for a burst.
6. **Recorded.** A row of `git_credential_issuances` is written before
   GitHub is asked: sandbox, session, owner, project, repository, operation,
   access, `fresh`, the runner's request id, then the outcome and the
   token's SHA-256 and expiry. A row left `pending` means the outcome is not known (the
   server stopped in between). The same rows are what the limit counts, so
   both hold across restarts and server instances. The audit log records
   issuance and refusals with their request ID, operation and outcome.
7. **Revocation storage.** Before the answer, the server seals the bearer
   with the same keys used for stored source control secrets. The envelope
   authenticates its issuance ID and the original API base URL. Only the
   revocation worker opens it, using the current key or a previous key
   during rotation. The response carries the git credential. Audit entries,
   logs and events carry no bearer or ciphertext. Tokens are also registered
   for redaction when issued and when opened for revocation.

**Revocation.** Session end or deletion, sleep, handoff, loss of project
access and connection removal queue immediate revocation. The job
authenticates `DELETE /installation/token` with that session's own bearer.
It retries through Postgres, even after a restart or removal of the App
configuration. On revocation, confirmed invalid credentials or provider
expiry, the job audits settlement and deletes the ciphertext in one
transaction. GitHub expires each token after one hour if revocation
cannot complete earlier.
[GitHub installation-token revocation](https://docs.github.com/en/rest/apps/installations#revoke-an-installation-access-token)

When GitHub's clock is ahead, the server caps the expiry advertised to the
runner at one hour on the server's clock. Cleanup uses GitHub's timestamp.

Installation tokens issued before the server could seal revocation
credentials keep their original one-hour expiry.

**What GitHub does not limit.** A token is bound to a repository, not to a
branch: a worker's write token can push to any branch its repository lets
the App push to. Protect the default branch on GitHub.

Run `gh` from the checkout you want to inspect. The sandbox wrapper asks the
runner for a read-only installation token scoped to that checkout, then sets
the GitHub CLI token and host for that invocation. Operations that write via
the API, including pull request creation, use the application's existing
commands and permissions. Multi-repository sessions use the primary for the
application's pull request workflow.

## Pull requests of sessions

The server opens them; a sandbox never holds a permission on pull requests.
Code: `apps/server/src/pull-requests/`.

- **Always the session's own branch.** From `sessions.branch` to the
  project's default branch. A request (the agent's `pull_request.requested`
  event, or the user's `POST /api/sessions/:id/pull-request`) brings a
  title, a description and the draft flag, nothing else. Only a worker
  session has one.
- **GitHub is asked, events are not believed.** Whether the branch was
  pushed (`getBranch`) and whether it already has an open pull request
  (`findPullRequestsByHead`) come from GitHub each time. `branch.pushed`
  events are written by a sandbox; the server records them in
  `session_branches` as a hint and decides nothing from them.
- **Idempotent.** The server looks for an open pull request whose head
  matches the session repository's owner, name and branch. If several
  match, it prefers the one targeting the default branch. The same lookup
  handles a creation GitHub refuses because another request already opened it.
- **One answer per request.** The agent's request is handled by a job
  enqueued in the transaction that stores its event, and answered with a
  `session.link_pull_request` or `session.fail_pull_request` command: the
  runner writes `pull_request.linked` or `pull_request.failed`, since the
  server never appends to the log of a session a runner owns. A unique index
  allows one answer per session and request id, so a job that runs twice
  answers once. While GitHub fails the job is retried (three times, a few
  seconds apart), then answers `host_unavailable`.
- **Bounded.** A sandbox writes `pull_request.requested` events, and each
  one makes the server ask GitHub. So a request is handled only for a live
  session whose runner announced `pull_requests` (any other is dropped
  before GitHub is asked), and at most 10 requests of a session are sent to
  GitHub in any 10 minutes (`PULL_REQUEST_REQUEST_LIMIT`): the next ones are
  answered `rate_limited`, with the time to ask again, without a call to
  GitHub. A request takes its place before GitHub is asked: a row of
  `session_pull_request_admissions`, written in one transaction under a lock
  of the session, so two requests handled at the same moment cannot both
  take the last place. Only retries of the event that reserved a place
  can reuse it. Another event with the same request ID is dropped. A
  refused request has no row: the time a refusal names is the
  time a place is free again, whatever was asked meanwhile. Rows are dated
  by the database, not by what events say. The user's route has no such
  limit, and still opens the pull request of a session that ended or whose
  runner is older.
- **The link and snapshot.** Opening and sync share one `pull_requests`
  row per session. The opening transaction links the PR and writes an
  initial snapshot for the Info panel. The POST response reflects the open
  or lookup response from GitHub. Sync fills in commits, checks and reviews.

| What happened                                                                 | Code                             |
| ----------------------------------------------------------------------------- | -------------------------------- |
| No connection serves the repository (no App, or not on an App's host)         | `not_configured`                 |
| The session is not a worker; the App may not write pull requests              | `forbidden`                      |
| The session has no branch; nothing was pushed to it yet                       | `no_branch`                      |
| The App is not installed on the repository                                    | `repository_unavailable`         |
| GitHub refused it (nothing to merge, an invalid title)                        | `rejected`, with GitHub's reason |
| GitHub's rate limit; more than 10 requests of a session's agent in 10 minutes | `rate_limited`                   |
| GitHub failed or did not answer                                               | `host_unavailable`               |

### From the sandbox: `gh`

`gh` in a session has a temporary read credential for one of the session's
repositories, asked for each command. From the workspace root of a session
with several repositories, pass `--repo <owner>/<repo>` (or `cd` into the
repository's folder); without it the command lists the checkouts. A
repository that is not the session's gets no credential, and every refusal
says why: no connection, not granted, the App not installed on the
repository. `gh pr create` opens the session's pull request through the
app, as `orch-pr` does, and `gh pr edit` / `gh pr ready` change its title,
description or draft state (`PATCH /api/runner/sessions/:sessionId/pull-request`:
the session's own pull request only, audited as `pull_request.edit`;
GitHub Enterprise Server cannot change the draft state this way). `gh pr
merge` points to `orch-merge`; other writes are refused: the sandbox never
holds a write token. See [protocol.md](protocol.md), "Provider CLIs in the
sandbox".

### Public repositories no App serves

The pull request and issue views of a session read a public repository no
connection serves without any credential, on github.com and the hosts of
the installation's connections, read-only (no merge button). A private one
is "not found, or private: connect the repository in Settings › Source
control". GitHub allows 60 such reads an hour per server address: past
that, the view says when to try again.

## Merging pull requests

The merge button of a session, an approved merge request, and the agent's
`orch-merge` when the project's "Agent merges" setting allows it all go
through `mergePullRequest` (`PUT /repos/{owner}/{repo}/pulls/{number}/merge`
with `sha` and `merge_method`). Code: `apps/server/src/pull-requests/`
(`merge.service.ts`), and [protocol.md](protocol.md), "Merging a pull
request".

- **What the owner must change.** Nothing for most pull requests: the App
  already has `Contents: write` and `Pull requests: write`. A pull request
  that changes `.github/workflows/*` also needs `Workflows: write`: GitHub
  refuses the merge without it. The server asks for a token with
  `workflows: write` only after such a refusal, so an App without it still
  merges every other pull request, and the person sees "the GitHub App needs
  the Workflows: write permission" for that one. To allow those merges,
  add the permission in the App's settings on GitHub and accept it on each
  installation.
- **Only the head the person saw.** The request names `expectedHeadSha`;
  GitHub refuses a head that moved since (409, `head_moved`).
- **Never retried.** A merge whose answer was lost (5xx, network) may have
  happened: the provider does not repeat it, the server re-reads the pull
  request at its next sync.
- **Approvals to merge.** When the organization or the project asks
  for approvals (protocol.md, "Approvals to merge"), the server counts the
  pull request's reviews (`listReviews`): each reviewer's latest decision,
  an approval only for the head commit (`commit_id`), never one by the
  author of the head commit or by a bot account. The author comes from
  `listPullRequestCommits`, or from `GET /repos/{owner}/{repo}/commits/{sha}`
  (`readCommitAuthor`, `contents: read`) when the list (at most 250 commits)
  stops before the head; with no account linked to it, no GitHub approval
  counts.
  This is the product's rule, on top of the branch protection's own.
- **Methods.** `readMergeMethods` reads `allow_squash_merge`,
  `allow_merge_commit` and `allow_rebase_merge` of the repository. GitHub
  returns them only to a token that can push; without them the merge
  control offers the project's default method alone.

| GitHub answered                                      | Refusal              |
| ---------------------------------------------------- | -------------------- |
| 409, the head was modified                           | `head_moved`         |
| 405, "… merges are not allowed on this repository"   | `method_not_allowed` |
| 405 (not mergeable, required checks or reviews), 422 | `not_mergeable`      |
| 403, or a workflow file without `workflows: write`   | `forbidden`          |

## Client behaviour

`GitHubHttp` (Node's `fetch`, no SDK) gives every call:

- **Timeout.** 15 s per attempt, response body included. The caller's
  `AbortSignal` aborts attempts and waits.
- **Conditional requests.** `GET` answers are kept with their `ETag` in a
  bounded in-memory cache and revalidated with `If-None-Match`. GitHub does
  not count a 304 against the rate limit, so polling unchanged data is free.
  GitHub is asked every time; the cache never answers on its own.
- **GitHub's own rendering, for the document views.** The reads behind the
  issue and pull request views (issue, its comments, pull request) ask for
  `application/vnd.github.full+json` and read `body_html`: where GitHub
  serves each image of the body from (its image proxy, or a signed address
  of a private upload that lasts five minutes) and which texts it linked
  (`github-rendered-markdown.ts`; see [markdown.md](markdown.md)). These
  answers are never confirmed from the cache, since a signed address
  expires, and a media type has its own cache entry. Every other read keeps
  the default media type.
- **Pagination.** `Link: rel="next"` is followed, 100 items per page, at most
  50 pages. A longer list is an error, never a silently truncated result. A
  next page outside the configured API is refused: a token is never sent to
  another origin.
- **Pagination and 304.** A list can grow past a page whose items did not
  change, and that page then answers 304. The `Link` header of the 304 is
  the one followed, and it replaces the cached one. When the 304 has no
  `Link` header and the unchanged page is full, nothing says whether a next
  page appeared, so the page is requested once more without `If-None-Match`.
  That costs a request per poll only for a list that ends exactly on a page
  boundary. The same doubt exists at the 50 page limit: a cached next link on
  the last page allowed is confirmed by a real request before the list is
  declared too long.
- **Rate limits.** Primary (`x-ratelimit-remaining: 0`, wait until
  `x-ratelimit-reset`) and secondary (`retry-after`). A wait of 20 s or less
  is waited out and the call retried, at most 3 times. A longer one fails at
  once with `rate_limited` and `retryAt`, and until then every call on the
  same installation fails the same way without reaching GitHub.
- **Transient failures.** A 5xx answer or a network failure is retried with
  exponential backoff (250 ms, 500 ms, 1 s) for `GET` only: a `POST` that
  failed may have been applied. A timeout is not retried.
- **Redirects.** Followed by the client itself, one hop at a time, at most
  five. Before each hop the target must be inside the configured API (same
  origin, below the base path); otherwise nothing is sent there and the call
  fails with a `server` error. So a token never reaches another origin or a
  path outside the API, and a request body is never sent elsewhere. A `GET`
  follows 301, 302, 303, 307 and 308 (GitHub answers 301 for a renamed
  repository). A `POST` follows only 307 and 308, which repeat it as it is;
  a 301, 302 or 303 would turn it into a `GET` and is refused.
- **Rejected or stale token.** When GitHub answers 401 to a cached token
  (revoked, or expired early), the call runs once more with a new token. The
  same happens on a 404 when the repository's name now designates another
  repository (see "How a call is authenticated").

Every failure is a `GitHostError` with a `kind`:

| Kind             | When                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------- |
| `not_configured` | No git host is configured.                                                              |
| `not_found`      | 404, 410: no such object, or the App cannot see it.                                     |
| `unauthorized`   | 401: wrong App id or key, or a token rejected twice.                                    |
| `forbidden`      | 403 that is not a rate limit, or an installation without the permission the call needs. |
| `rate_limited`   | 403 or 429 with a rate limit; `retryAt` says when to try again.                         |
| `validation`     | Other 4xx (422 mostly): invalid input, or a pull request that exists.                   |
| `server`         | 5xx, or an answer that cannot be used (not JSON, unexpected shape).                     |
| `transport`      | No answer: network failure, or the caller aborted.                                      |
| `timeout`        | No answer within the time limit.                                                        |

## Secrets

- The private key (whole, and line by line) and the webhook secret are
  registered with the server's redactor at start. Those of an App connected
  from the app (and its client secret) are registered when GitHub returns
  them, and at each start when the server opens them; in Postgres they are
  sealed ([protocol.md](protocol.md), "Secrets at rest"). Every token is registered
  the moment GitHub returns it, before anything else can see it. A log line
  or a stored event that contains one shows `[redacted]`, including an event
  in which an agent printed its git remote.
- Tokens stay registered until one day after they expire, then are dropped,
  so a long-running server does not search for thousands of dead values in
  every log line.
- **By format too.** The registry of values lives in server memory: a server
  that restarts has forgotten every token it issued, while those tokens stay
  valid for the rest of their hour and a sandbox can still deliver output
  that quotes them. So installation tokens are also recognised by their
  shape (`GITHUB_INSTALLATION_TOKEN_FORMAT`, registered at startup even with
  `ORCH_GIT_HOST=none`): `ghs_` followed by a run of token characters. That
  covers both forms GitHub issues, the 40 character
  one and, since 2026, `ghs_<app id>_<JWT>` of about 520 characters; the
  rule assumes no length, as GitHub asks. It applies wherever the values do:
  log lines, every event before it is stored (so an event resent after a
  restart is still the event that was stored), a command's rejection reason,
  and the title and description of a pull request before GitHub gets them.
  What it does not catch: a token cut in two by the stream it travels in
  (the end of one stored chunk and the start of the next), and a token
  inside an identifier, which redaction keeps as it is.
- Error messages are built from the method, the path and GitHub's `message`
  field. Request headers and response bodies never enter an error or a log
  line, and the underlying error is not attached as `cause`.

## Pull request sync

Code: `apps/server/src/pull-requests/`. Tables: `pull_requests` (one row per
followed session) and `pull_request_actions` (migration `pull-requests`).
The contracts (`PullRequestDetail`, the board's inputs, the toggles, the
prompt sources) are in [protocol.md](protocol.md), "Pull request" and
"Session automation".

**Which sessions.** A worker session with a branch and a repository URL of
the form `https://HOST/OWNER/NAME`, not archived. The first read asks the
git host for `OWNER/NAME` and compares the host of its answer with the
session's URL: a repository that lives elsewhere (another forge with the
same owner and name) is never read again (`sync_error_kind = unsupported`).

**Discovery.** While no pull request is linked, the server lists the open
pull requests whose head is the session's branch in that repository (forks
excluded) and links the newest. The runner is told once
(`session.link_pull_request`, origin `detected`) when it announced
`pull_requests`; a command stored for a runner that comes back without the
capability waits for one that has it. When a read first sees the linked pull
request close or merge, the next pass searches the branch for a successor.
A later sync request also searches that branch for a new pull request.

**What one sync reads**, one call after the other:

| Part                     | Call                                                  | Token permission      |
| ------------------------ | ----------------------------------------------------- | --------------------- |
| the repository (once)    | `getRepository`                                       | `metadata: read`      |
| the pull request to link | `findPullRequestsByHead` (until linked)               | `pull_requests: read` |
| state, mergeability      | `getPullRequest`                                      | `pull_requests: read` |
| commits                  | `listPullRequestCommits`                              | `pull_requests: read` |
| check runs of the head   | `listCheckRuns` (through `listPullRequestChecks`)     | `checks: read`        |
| statuses of the head     | `getCombinedStatus` (through `listPullRequestChecks`) | `statuses: read`      |
| reviews                  | `listReviews`                                         | `pull_requests: read` |
| review comments          | `listReviewComments`, only with the toggle            | `pull_requests: read` |

An App without `Checks` or `Commit statuses` permission still works: that
part is left out (the checks then read `none`), logged once, and asked again
after 30 minutes.

**Scheduling.** Each row has a `next_sync_at`. Every 5 s a dispatcher pass
claims the rows that are due (it pushes their time 3 minutes ahead, a lease)
and enqueues one pg-boss job `pull_request.sync` per session, in the same
transaction. Queue: 2 retries, an attempt expires after 120 s, a finished
job is removed after an hour. The job reads
GitHub outside any transaction, then stores everything in one transaction
that also completes the job: an attempt whose claim was cancelled or expired
commits nothing, so two attempts never both act. After a restart the rows
say what is due; nothing is kept in memory.

An open pull request linked to a session on a GitHub App connection without
webhooks is due again after 60 seconds. The table shows the other
scheduling rules.

| Situation                                                                    | Next read |
| ---------------------------------------------------------------------------- | --------- |
| checks running, mergeability not computed yet, an automatic fix in flight    | 15 s      |
| the pull request changed, or its session had an event, in the last 2 minutes | 15 s      |
| a change or session activity in the last 30 minutes                          | 60 s      |
| open and quiet                                                               | 5 min     |
| no pull request yet, session active in the last 10 minutes                   | 30 s      |
| no pull request yet, session idle                                            | 5 min     |
| just closed or merged, session remains unarchived                            | next pass |
| terminal after the branch search, ended without a pull request, or archived  | not read  |

A session that is unarchived is due at once. A request (a webhook delivery,
the end of an automatic fix) makes a row due now, also a closed or merged
one, which is then read once. So does a change of the session's toggles,
which a dispatcher pass notices by itself: the row remembers the toggles a
sync was last asked for (`automation_seen`).

A completed built-in review also makes the pull request due. Its verdict is
combined with the host's reviews for the PR detail and board. A built-in
verdict counts towards the review state while it belongs to the current head.

A request that arrives while the git host is being read marks that reading
as superseded: its copy is stored, no automatic action is taken on it (the
push that caused the request may have replaced the head it read), and the
pull request is read again at once.

**Cost.** Every read is a conditional request (`If-None-Match`, from the
client's cache); an unchanged answer is a 304, which GitHub does not count.
The ETag of each answer is stored with the copy (`pull_requests.etags`):
when a reading reports the same ETags, the copy is not written again and no
signal is published. After a restart the client's cache is empty, so the
first read of each pull request downloads its six answers once; their ETags
equal the stored ones and nothing is written.

**Failures** are recorded on the row (`sync_error`, `sync_error_kind`,
`sync_failures`) and keep the last good copy:

| Failure                                                          | Next read                                      |
| ---------------------------------------------------------------- | ---------------------------------------------- |
| rate limit                                                       | when GitHub says it ends, plus 2 s             |
| GitHub fails or does not answer (5xx, network, timeout, 422)     | 30 s, doubling with each failure, up to 15 min |
| the App cannot see the repository, or is refused (404, 401, 403) | 30 min                                         |
| the pull request's page is not an `https` URL                    | 30 min; it is not linked                       |

A rate limit is the host's deadline, stored on the row (`not_before`) until
a read is answered again. A request for an immediate sync (a webhook
delivery, a toggle, the end of a fix) is recorded but cannot make the row
due before it: after a restart the client has forgotten the limit, and the
row is what keeps the server from asking. The deadline is per row: after a
restart, each other pull request of the same installation learns the limit
from one refused request of its own.

**Automation** (the toggles of a session, see protocol.md). Each action is
recorded in `pull_request_actions` in the transaction that sends it, under a
unique key: the head commit for a `ci_failure` prompt, the head commit and
the conflict episode for a `merge_conflict` prompt, the comment or review id
for review comments, the pull request number for "Archive on merge". A
second record is refused by the unique index, which rolls the whole
transaction back.

## Webhook

`POST /api/webhooks/github` receives the deliveries of the `ORCH_GITHUB_*`
App, and `POST /api/webhooks/github/:connectionId` those of an App connected
from the app (`gitHubAppWebhookPath`). They are the routes besides login and
health that need no login session: each delivery is authenticated by its
`X-Hub-Signature-256` header, the HMAC SHA-256 of the body keyed with the
App's webhook secret, `ORCH_GITHUB_WEBHOOK_SECRET` or the one GitHub
generated for a connection (`verifyWebhookSignature`, constant-time
comparison, on the bytes exactly as received). An unknown connection
answers 404.

An App connected from the app has its webhook set up by its manifest. For
the App of the environment, set it up on GitHub: webhook URL
`https://YOUR-HOST/api/webhooks/github`, content type `application/json`, the
secret, and the events "Pull requests", "Pull request reviews", "Pull request
review comments", "Pull request review threads", "Check runs", "Check
suites", "Statuses", "Pushes" and "Issues".

The "Issues" event makes [Task Sync](task-sync.md) rules due at once and
starts `issue.opened` automations. An App created before it was added keeps
working without it (Task Sync polls every rule), but has no `issue.opened`:
enable it in the App's settings under **Permissions & events → Subscribe to
events → Issues**. The Issues permission it needs is already requested.

`installation` and `installation_repositories` deliveries (GitHub sends them
to every App) make the server read the App's installations again, with the
App's own JWT (a `source_control.check` job for the connection): like every
delivery, a hint, never data.

A delivery is a hint, never data: nothing of it is stored. The server
selects the followed sessions of the delivery's repository by the pull
request number, the head commit or the branch it names, makes them due now
and runs a dispatcher pass. Replaying a delivery costs one read and changes
nothing. Polling continues either way, so a lost delivery only costs time.

| Answer | When                                                              |
| ------ | ----------------------------------------------------------------- |
| 202    | signed; the body says how many sessions will be read (`sessions`) |
| 401    | signature missing or wrong                                        |
| 400    | signed, but the body is not JSON                                  |
| 413    | larger than 5 MB                                                  |
| 415    | not `application/json`                                            |
| 501    | no webhook secret is configured (or no git host)                  |
| 404    | `/api/webhooks/github/:id`: no such GitHub connection             |

## Tests and the fake GitHub server

No test calls github.com. `apps/server/test/fake-github.ts` is an in-process
HTTP server that implements the endpoints above with GitHub's rules:

- it verifies the App JWT with the public key of a key pair generated at test
  time (no key is committed), including `iss`, `iat` and the 10 minute limit
  on `exp`;
- its tokens expire, and are bound to the repositories and permissions they
  were created with: a token used on another repository gets 404, one used
  beyond its permissions gets 403;
- ETag and 304, `Link` pagination, a rate limit that counts requests (and
  does not count a 304), a scriptable clock (`advance`), and faults queued
  with `failNext` (an error status, a delay, a dropped or stalled
  connection).

State is scripted with `addInstallation`, `addRepository`, `addBranch`,
`addPullRequest`, `addCommit`, `addCheckRun`, `addStatus`, `addReview` and
`addReviewComment`. `webOrigin` sets the origin of the pages it reports (a
real host reports `https` pages, the fake listens on plain HTTP), and
`clearFaults` drops the faults no request consumed, and `tokenFormat` makes
it issue tokens in either form GitHub has used (40 characters, or the
`ghs_<app id>_<JWT>` of today). The file imports only
`node:` modules and runs under plain Node, so a later change can start it as
its own process for the end-to-end test.

The one-click flow adds to the fake what it calls, and several Apps at once:
`createManifestCode(manifest, owner)` does what GitHub's "Create GitHub App"
page does with a posted manifest (it hands out a code, valid once and for an
hour), and the server's `POST /app-manifests/{code}/conversions` then
creates the App with a key pair of its own (`addApp` scripts one directly).
Each installation belongs to one App (`addInstallation({ appId })`): an
App's JWT only sees, and only gets tokens for, its own installations. It
also answers `GET /app`, `GET /app/installations` and
`GET /installation/repositories`. The flow itself is tested in
`apps/server/test/github-app-flow.int.test.ts`, the generic routes in
`apps/server/test/source-control-routes.int.test.ts`.

The server's side of sandbox credentials and pull requests is tested in
`apps/server/test/git-credentials.int.test.ts`,
`apps/server/test/pull-request-opening.int.test.ts` and
`apps/server/test/pull-requests.int.test.ts` with the real server, fake
GitHub and scripted runners.

## Not covered yet

- The sync follows one pull request per session, on the session's own
  branch, in the repository of its URL. Pull requests from forks, and a
  second pull request of the same branch while the first is open, are not
  followed.
- After the final branch search, later changes to a terminal pull request or
  a successor opened later need another sync request, such as a webhook.
- GitHub does not say which checks a branch requires, nor whether a review
  is required: every check counts, and a review is always expected.
- Review threads cannot be told resolved through this API: "Automatically
  fix review comments" sends every review comment it has not sent yet.
- One sync job runs at a time per server instance: a few dozen pull requests
  with running checks are fine, hundreds would queue.
- Pull request requests are handled one at a time per server instance.
- The end-to-end test does not run the fake GitHub: git credentials and pull
  requests are covered by integration tests only.
- The token and response caches are per server process. Several server
  instances each keep their own, which costs requests, not correctness.
- Write operations other than opening a pull request (comment, merge, update
  a branch) and the GraphQL API.
- The one-click flow runs against the fake only. Its GitHub Enterprise
  Server URLs (`/settings/apps/new` and the API under `/api/v3`) follow
  github.com's and are not confirmed on a real server, nor is a GitHub
  Enterprise Server that sends the manifest's form post through a login
  redirect to another origin (the form page's `form-action` allows the
  GitHub's own origin only).
- The check of the environment's App is kept in each server's memory (it
  has no row): another server instance checks it on its own, and until its
  first check (an hour after start, on demand, or on an `installation`
  delivery) it ranks as reaching every repository of its host, as before
  connections existed.
- Not run against github.com or a GitHub Enterprise Server: every test uses
  the fake. In particular it is not known whether GitHub's ETag changes when
  only the pagination of a list changes, nor whether its 304 carries a `Link`
  header; the client is correct in each case. Nor whether an ETag survives
  the hourly change of token: if it does not, each pull request is
  downloaded once an hour instead of answered 304, and the stored copy is
  compared by content, so nothing else changes.
