# Agent accounts

The user settings page "Agent accounts" (`/settings/agent-accounts`,
`AGENT_ACCOUNTS_SETTINGS_PAGE_PATH`; docs/protocol.md "Agent accounts"): the
credentials each person gives the agents of their own sessions. There is no
mockup; it reuses the settings modal's visual language (SPEC.md "Modal
(project settings)"): the sections' navigation on the left (`SettingsNav`,
shared with the instance settings pages: "Your settings", then "Instance
settings" for admins: "Source control" and "Single sign-on"), the section on
the right with its 20px title. On phones the navigation is a row of tabs
above the section and the two options of an agent stack.

## Opening it

The sidebar footer's key link ("Agent accounts", `AgentAccountsLink`), for
every account. A server from before agent accounts answers its own 404: the
page says so.

## One block per agent

- Where its sessions take their credential from (`source`): the default
  account, the server's token, Codex's sign-in inside each session, or
  nothing (in orange: Claude Code sessions cannot start).
- The accounts: label, kind, masked hint, status (dot and word), a
  "Default" pill or "Use for sessions", and remove (with a confirmation that
  says what happens to running sessions).
- **Sign in with the CLI** (`SignInPanel`): what it does (the unmodified
  CLI's own sign-in, credentials on a private volume the app never reads),
  then the steps as the server reports them, read every second until the
  sign-in ends: the vendor's page (a link opened in a new tab, its host
  shown), then for Claude a field for the code the page shows, for Codex the
  one-time code to enter there; the outcome, with the server's sentence for
  a failure, and "Start again". A sign-in still running when the page opens
  is followed.
- **Paste a key or token** (`PasteSecretForm`): what each accepted secret
  means, a password field (no autocomplete) and an optional label. The
  format is checked first with the protocol's rule, so a text that is not a
  key is never sent. Without `ORCH_ENVIRONMENT_KEY` on the server, a notice
  replaces the field.

The pasted secret and the sign-in code are sent with plain requests (never
as mutation variables, which the query client keeps), the fields are
cleared as soon as they are sent, and neither is put in the URL, storage or
a log. Responses are parsed with the protocol's strict schemas.

Tests use the mock routes of `fixtures.ts` (scenarios: `agentAccounts`,
`agentLogin`, `agentAccountsState`); the sign-in tests answer the sign-in
routes themselves to move it forward.
