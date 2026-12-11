# Git host: GitHub App

How the server talks to GitHub: as a GitHub App, with short-lived tokens that
are each limited to one repository. Code: `apps/server/src/git-host/` (the
`GitHostProvider` interface the rest of the server depends on) and
`apps/server/src/github/` (the GitHub implementation). See also
ARCHITECTURE.md, "Security model".

**Status.** This is the foundation only. Nothing in the product calls it yet:
there is no API route, no database table and no protocol message for it.
Giving sandboxes git credentials, opening pull requests from sessions and
tracking them come in later changes that build on this module.

## Without GitHub

Every setting below is optional. A server without them starts and works as
before; `GitHostProvider.configured` is `false` and every operation fails with
a `GitHostError` of kind `not_configured`.

## Create the GitHub App

1. On GitHub: Settings, Developer settings, GitHub Apps, New GitHub App.
2. Repository permissions. Grant what you want the server to be able to do;
   a call that needs a permission the App lacks fails on its own, the others
   keep working.

   | Permission      | Level          | Used for                                       |
   | --------------- | -------------- | ---------------------------------------------- |
   | Metadata        | Read           | Always granted by GitHub. Repository lookup.   |
   | Contents        | Read and write | Credentials for clone, fetch and push.         |
   | Pull requests   | Read and write | Open pull requests; read reviews and comments. |
   | Checks          | Read           | Check runs of a commit.                        |
   | Commit statuses | Read           | Combined status of a commit.                   |
   | Actions         | Read           | Only if a caller asks credentials for CI logs. |
   | Workflows       | Write          | Only if workers must change workflow files.    |

3. Generate a private key (a `.pem` file is downloaded) and note the App id.
4. Install the App on the account, on **selected repositories**: the server
   can only ever reach repositories the installation includes.

## Configuration

| Variable                           | Meaning                                                                                               |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `ORCH_GIT_HOST`                    | `github` or `none`. Default: `github` when the App id or key is set, otherwise `none`.                |
| `ORCH_GITHUB_APP_ID`               | App id (or client id). Required for GitHub.                                                           |
| `ORCH_GITHUB_APP_PRIVATE_KEY`      | The private key, PEM text. Newlines may be written as `\n` to keep it on one line.                    |
| `ORCH_GITHUB_APP_PRIVATE_KEY_FILE` | Path of the `.pem` file, instead of the variable above. Set one of the two, not both.                 |
| `ORCH_GITHUB_API_URL`              | REST API base URL. Default `https://api.github.com`; GitHub Enterprise Server: `https://HOST/api/v3`. |
| `ORCH_GITHUB_WEBHOOK_SECRET`       | Secret that signs webhook deliveries, 16 characters or more. Optional; no webhook route exists yet.   |

The server refuses to start when the configuration is incomplete or the key
does not parse; the message names the variable and never quotes its value.
With `ORCH_GIT_HOST=none` the GitHub variables are ignored, valid or not:
none of them is checked unless GitHub is selected. A plain `http://`
API URL is accepted (tests use it) with a warning in the logs: tokens would
travel in clear text.

**With compose**, put these variables in the secrets file (`.env.secrets`,
see `ORCH_SECRETS_FILE` in `deploy/compose/.env.example`), not in `.env`: the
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
   the App is not installed on that repository (`not_found`).
3. **Installation access token.**
   `POST /app/installations/{id}/access_tokens` with `repositories: [name]`
   and the `permissions` of the caller. The server never asks without both:
   GitHub would then grant every repository and every permission of the
   installation.
4. **Check.** The answer must name exactly that repository and exactly those
   permissions (plus the `metadata: read` GitHub always adds). A broader
   token is refused with a `server` error and never handed out.

Tokens last one hour on GitHub. They are cached in server memory per
repository and permission set, reused until five minutes before they expire,
then replaced. The cache holds nothing that cannot be issued again: after a
restart the next request asks GitHub. Postgres never sees a token.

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

| Operation                                         | Token permission       |
| ------------------------------------------------- | ---------------------- |
| `getRepository`                                   | `metadata: read`       |
| `getPullRequest`, `findPullRequestsByHead`        | `pull_requests: read`  |
| `listPullRequestCommits`, `listReviews`, comments | `pull_requests: read`  |
| `createPullRequest`                               | `pull_requests: write` |
| `listCheckRuns`                                   | `checks: read`         |
| `getCombinedStatus`                               | `statuses: read`       |
| `issueRepositoryCredential`                       | what the caller names  |

`issueRepositoryCredential` is the one operation that returns a token, for a
consumer outside the server (a sandbox running git). The caller names the
repository and the permissions, for example `contents: write` and
`pullRequests: write` for a worker, `contents: read` for a clone. Git uses the
token as the HTTPS password with the username `x-access-token`.

## Client behaviour

`GitHubHttp` (Node's `fetch`, no SDK) gives every call:

- **Timeout.** 15 s per attempt, response body included. The caller's
  `AbortSignal` aborts attempts and waits.
- **Conditional requests.** `GET` answers are kept with their `ETag` in a
  bounded in-memory cache and revalidated with `If-None-Match`. GitHub does
  not count a 304 against the rate limit, so polling unchanged data is free.
  GitHub is asked every time; the cache never answers on its own.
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

| Kind             | When                                                                  |
| ---------------- | --------------------------------------------------------------------- |
| `not_configured` | No git host is configured.                                            |
| `not_found`      | 404, 410: no such object, or the App cannot see it.                   |
| `unauthorized`   | 401: wrong App id or key, or a token rejected twice.                  |
| `forbidden`      | 403 that is not a rate limit: the token lacks the permission.         |
| `rate_limited`   | 403 or 429 with a rate limit; `retryAt` says when to try again.       |
| `validation`     | Other 4xx (422 mostly): invalid input, or a pull request that exists. |
| `server`         | 5xx, or an answer that cannot be used (not JSON, unexpected shape).   |
| `transport`      | No answer: network failure, or the caller aborted.                    |
| `timeout`        | No answer within the time limit.                                      |

## Secrets

- The private key (whole, and line by line) and the webhook secret are
  registered with the server's redactor at start. Every token is registered
  the moment GitHub returns it, before anything else can see it. A log line
  or a stored event that contains one shows `[redacted]`, including an event
  in which an agent printed its git remote.
- Tokens stay registered until one day after they expire, then are dropped,
  so a long-running server does not search for thousands of dead values in
  every log line.
- Error messages are built from the method, the path and GitHub's `message`
  field. Request headers and response bodies never enter an error or a log
  line, and the underlying error is not attached as `cause`.

## Webhook signature

`verifyWebhookSignature(secret, rawBody, header)` in
`apps/server/src/github/github-webhook-signature.ts` checks the
`X-Hub-Signature-256` header (HMAC SHA-256, constant-time comparison). It is
a pure function; the route that will use it is not built yet. It needs the
request body exactly as received, before any JSON parsing.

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
`addReviewComment`. The file imports only `node:` modules and runs under
plain Node, so a later change can start it as its own process for the
end-to-end test.

## Not covered yet

- No route, job or table uses the module; nothing reaches a sandbox.
- Webhook deliveries are not received (only the signature check exists).
- Tokens are not revoked when a session ends; they expire after an hour.
- The token and response caches are per server process. Several server
  instances each keep their own, which costs requests, not correctness.
- Write operations other than opening a pull request (comment, merge, update
  a branch) and the GraphQL API.
- Not run against github.com or a GitHub Enterprise Server: every test uses
  the fake. In particular it is not known whether GitHub's ETag changes when
  only the pagination of a list changes, nor whether its 304 carries a `Link`
  header; the client is correct in each case.
