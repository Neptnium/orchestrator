# Command-line client

Build the CLI from a workspace with dependencies installed and Node 24.5 or
later.

```sh
pnpm --filter @app/cli build
SLUG=$(node --input-type=module -e "import { APP_SLUG } from './packages/protocol/src/naming.ts'; console.log(APP_SLUG)")
CLI="./apps/cli/dist/$SLUG"
"$CLI" version
```

The build produces one executable named after the product slug. Copy it
to a directory on your PATH to use it outside the workspace. It needs Node
24 and uses the local Git installation for checkout.

## Sign in

Create a personal access token in **User settings → Tokens**. Give it
`account.read` for `login` and `whoami`, plus the scopes for the commands
you plan to use. See [the HTTP API](api.md#authentication).

Supply the token on standard input or via `ORCH_TOKEN`. Use HTTPS for a
server reached over an untrusted network.

```sh
"$CLI" login https://your-instance.example < /path/to/private/token-file
"$CLI" whoami --json
"$CLI" projects list
```

Login validates the token before replacing saved credentials. It stores the
URL and token in `credentials.json` in the product's configuration directory.
The directory is under `$XDG_CONFIG_HOME` when it is an absolute path, under
`%APPDATA%` on Windows, or under `~/.config` by default. The credentials file
is created with mode `0600` on POSIX systems.

`login URL` uses the supplied URL. `login` without a URL uses `ORCH_URL`.
Login uses `ORCH_TOKEN` when `ORCH_URL` is unset or matches the login URL.
When the URLs differ, supply the token on standard input.

For subsequent commands, set `ORCH_URL` and `ORCH_TOKEN` together to use a
different server. The saved token is tied to its saved URL. Setting only
`ORCH_TOKEN` uses the saved URL. `logout` removes the saved file. Environment
overrides remain available to subsequent invocations. Revoke a token from
**User settings → Tokens** to invalidate it on the server.

## Commands

| Command                                                                              | Token scope                  |
| ------------------------------------------------------------------------------------ | ---------------------------- |
| `login [URL]`                                                                        | `account.read`               |
| `logout`                                                                             | None                         |
| `whoami`                                                                             | `account.read`               |
| `projects list [--organization ID]`                                                  | `project.read`               |
| `sessions list [--project ID\|none] [--organization ID] [--archived]`                | `session.read`               |
| `sessions create NAME [--project ID] [--repo URL] [--driver DRIVER] [--title TITLE]` | `session.create`             |
| `sessions show ID`                                                                   | `session.read`               |
| `sessions send ID TEXT`                                                              | `session.prompt`             |
| `sessions stop ID`                                                                   | `session.manage`             |
| `sessions logs ID [--follow] [--after SEQ]`                                          | `session.read`               |
| `sessions approve ID REQUEST_ID [--option OPTION_ID]`                                | `session.approve_permission` |
| `sessions deny ID REQUEST_ID [--option OPTION_ID]`                                   | `session.approve_permission` |
| `sessions checkout ID [--remote NAME]`                                               | `session.read`               |
| `version`                                                                            | None                         |

Use `--help` to print the command list. Every command accepts `--json`.
Most commands emit one JSON document. Logs emit newline-delimited JSON,
one persisted event per line. Errors go to stderr and use a JSON object with
`error` and, for HTTP errors, `status` when `--json` is set. Plain-text output
uses no colour.

Quote prompt text with spaces. Use `--` before positional arguments that
start with a dash. Create returns the session while it provisions. Send,
approve and deny return the queued command ID. Stop returns the session's
current status as the server processes the request.

Logs replay the timeline from sequence zero or the exclusive `--after`
cursor. `--follow` continues receiving live events and reconnects after
transient failures from the last received event ID. Press Ctrl-C to stop
following. Use the request ID shown by a `permission.requested` event when
approving or denying it.

### Checkout

Run checkout in a Git working tree for the session repository. The CLI
fetches the session branch from the matching local remote (`origin` by
default). HTTPS and SSH remotes are supported, using Git's existing
credentials. SSH remotes match by hostname and repository path. HTTPS remotes
also match the HTTPS port. The branch must be pushed to that remote.
Checkout creates a branch at the fetched tip if it is missing. If the branch
already exists locally, the CLI switches to it at its local tip. Git applies
its normal checks for local changes and branches in other worktrees.

### Exit codes

| Code | Meaning                                                                     |
| ---- | --------------------------------------------------------------------------- |
| 0    | Success                                                                     |
| 1    | Other failure, such as a transport, server, configuration-file or Git error |
| 2    | Invalid command arguments or connection settings                            |
| 3    | Missing, invalid, expired or revoked login token                            |
| 4    | Forbidden by token scope or account permissions                             |
| 5    | Resource unavailable (HTTP 404)                                             |
| 130  | Interrupted with Ctrl-C                                                     |

## Typed API client

Use `@app/api-client` from another workspace package. It uses standard
`fetch` and the response schemas in `@app/protocol`.

```ts
import { ApiClient, ApiHttpError } from '@app/api-client';

const client = new ApiClient({ url, token });

try {
  const page = await client.listEvents(sessionId);
  for await (const frame of client.streamSession(sessionId, {
    after: page.nextAfter,
    signal,
  })) {
    if (frame.type === 'session-event') {
      console.log(frame.data.seq, frame.data.type);
    }
  }
} catch (error) {
  if (error instanceof ApiHttpError && error.status === 401) {
    // Ask the user for a fresh token.
  } else {
    throw error;
  }
}
```

Paginate with `nextAfter` while `hasMore` is true. The stream yields typed
session events and status, review and pull-request snapshots. Only session
events advance the resume cursor. Retryable network and HTTP 5xx failures
trigger reconnects. Other HTTP failures reject with `ApiHttpError`, which
includes the status, the parsed API error when present and the
`Retry-After` header. `ApiClientError` distinguishes input, network and
response errors. Pass an `AbortSignal` to cancel requests and reconnects.
