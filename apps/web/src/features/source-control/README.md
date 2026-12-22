# Source control

The Source control page at /settings/source-control manages the server's
GitHub and GitLab connections. Instance admins can open it in the Organization
group of the settings sidebar, or in the drawer on phones.

## Opening it

- Choose "Instance settings" in the sidebar's account menu. This entry is
  visible only when `Me.admin` is true. A server from
  before source control (no `admin`) shows nothing; the page still answers
  at its URL ("This server does not manage source control connections yet").
- Every browser callback of a connection flow ends on the page with
  `?connection=&outcome=` or `?error=` (`SourceControlRedirectQuerySchema`,
  lenient: an unknown value reads as absent). The page shows the message
  above the list, focused, until its close button drops the query.

## Connections

Each row: provider monogram (no other product's logo), name, provider and
host, status (dot and word) with the reason's sentence (or the server's
message for a reason this client does not know), what it reaches (a GitHub
App's installations, a GitLab user), what it offers (capabilities this
client knows) and what it does not, with why (`limitations`). Actions:
"Install on GitHub" for an App installed nowhere, "Authorize on GitLab" (or
"Authorize again"), "Open on GitHub", "Check now", and remove (with a
confirmation; not for an App still served from the `ORCH_GITHUB_*`
variables, which manage it until the server imports it as a stored
connection).

Each connected provider lists the repositories visible to it. The two groups
show which repositories the current organization has authorized for sessions.
Instance admins can search the list, authorize a repository or revoke an exact
grant. A row covered by a wildcard identifies the broader grant that applies
to it. For a GitHub App, use
"Add repositories on GitHub" to change the repositories on the installation.

## Merge rules

Under the connections, the card "Merge rules" (`MergeRules.tsx`) edits the
two fields of the organization's policy that decide when a pull request may
merge: "Require the git host to enforce review on the base branch"
(`requirePullRequestReview`) and "Approvals to merge" (`approvalsToMerge`). A
project can ask for more approvals in its own settings. It is shown to whoever may
manage the organization's policies, including an organization admin without
an instance role, who sees the card and the notice that connections need an
instance admin. A save sends these two fields only
(`PUT /api/organizations/:id/merge-rules`): the server replaces them in the
stored policy and keeps every other field, so what another page or
administrator saved meanwhile is never written back.

## Connecting

- **GitHub** (`GitHubConnectForm`): owner (personal account or an
  organization by login), GitHub address (github.com or an Enterprise
  Server), optional App name. Continue posts `StartGitHubAppRequest`, checks
  that `postUrl` is on the chosen GitHub, then sends the browser to the
  server's manifest form page,
  `GET /api/source-control/github/manifest/form?state=…`
  (`gitHubManifestFormUrl`, added by G1), which posts the manifest to
  GitHub under its own Content Security Policy: the app's own policy keeps
  `form-action` to its origin, so the app cannot post it itself. A failed
  start shows the server's refusal; a failed return comes back with `?error=`.
- **GitLab** (`GitLabConnectForm`): GitLab address, the redirect URI and
  scopes to copy into a new OAuth application, application ID, secret,
  optional name, and on a self-managed GitLab the push through External bots
  opt-in. Register and authorize posts `RegisterGitLabRequest`, then starts
  the authorization and sends the browser to `authorizeUrl` once it is
  checked to be on that GitLab. The secret is write-only: sent with a plain
  request (not as mutation variables, which the query client keeps), cleared
  as soon as it is sent, never put in the URL, storage or a log.
- Back from a provider through the browser's back-forward cache resets the
  "Opening GitHub…" state (`useBackForwardReset`).
- The forms' plain requests do not go through the query client, so a 401
  (expired login) is relayed to it (`useLoginRecovery`): the app opens the
  login page and comes back here, as for any other request.
- A change the server confirmed (a check, a registration, a removal) is
  applied to the list after cancelling the list reads in flight (an older
  read answering late would undo it), then the list is read again. A
  check's answer only updates a row still listed (it may arrive after the
  connection was removed); only a registration adds one. While a row's
  authorization is pending (its own, or the connect form's for the
  connection it just registered), or the browser is leaving for GitLab, its
  Check now, Authorize and Remove wait (a removal would drop the OAuth state
  the browser is about to use); an action resets only the other's finished
  error.

Tests use the mock routes of `test/fixtures/v2/source-control/` (scenarios:
`sourceControlConnections`, `sourceControlState`, `sourceControlEncryption`,
`sourceControlWebhooks`; a registered GitLab connection is kept in
`sourceControlRegistered`).
