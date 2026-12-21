# Agent accounts

Personal settings let you manage the credentials agents use in your sessions.
Agent accounts are at /settings/agent-accounts, with one settings card per
agent. On phones, open the settings navigation in the drawer.

## Opening it

Choose "Agent accounts" in the sidebar's account menu. A server from before agent accounts answers its own 404: the
page says so.

## One block per agent

- Where its sessions take their credential from (`source`): the default
  account, the server's token, Codex's sign-in inside each session, or
  nothing (in orange: Claude Code sessions cannot start).
- The accounts: label, kind, masked hint, status (dot and word), a
  "Default" pill or "Use for sessions", and remove (with a confirmation that
  says what happens to running sessions).
- **Sign in with the CLI** (`SignInPanel`): what it does (the unmodified
  CLI's own sign-in, credentials on a private volume for sessions and model refreshes),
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
