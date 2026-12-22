# Upgrading

Choose a target from the [GitHub releases](https://github.com/Neptnium/orchestrator/releases)
and read the [changelog](../CHANGELOG.md) for all releases you will cross.
Follow any release-specific steps before starting the new server. Use the same
product version for the server, sandbox and restricted-egress images and the
Helm chart. In Settings, **Version** shows the loaded web build. To check a
server replica directly, request `/api/health/live` and read its `version`.

## Back up first

- For Compose with local blob storage, use the bundled backup script from
  the installation root. Set `ORCH_BACKUP_DIR` to protected storage and
  verify the archive by restoring it to a fresh stack.

  ```sh
  scripts/backup.sh
  ```

  See [Backups and recovery](backup-recovery.md) for scope and restore steps.
  For other deployments, back up Postgres and the blob store with your
  deployment's tools. Pause writes for a consistent recovery point.

- Back up workspace volumes or claims and any agent sign-in volumes you
  plan to restore. Save the current deployment settings and image references
  so you can recreate that version.
- Back up the application's secrets, including `ORCH_ENVIRONMENT_KEY` and any
  previous keys still needed by your data. Include `.env` and the configured
  secrets file for Compose, or the backing Kubernetes Secrets for Helm. Keep
  credentials and backups in protected storage.

## Startup and rolling updates

The server applies pending Kysely migrations at startup, before registering
as a replica, starting jobs or accepting traffic. Postgres serializes
migration runs, so replicas starting together share one migration history.
Wait for `/api/health/ready` before sending traffic to each new server.
An incoming server that sees an applied migration absent from its build stops
with the migration name and recovery instructions. A replica already serving
keeps its readiness during an additive rollout as long as all of the
migrations it knows remain applied.

Every migration used during a rolling update must support reads and writes by
both the previous and incoming versions. Add columns or tables first. Give
new columns a compatible default or allow older writers to omit them. Keep
old names, types, constraints, and data formats readable and writable. When a
backfill or dual write is needed, complete the transition before a later
release removes old schema or behavior. Bound locks on hot tables so old
replicas can serve during startup. Apply the same compatibility rule to
persisted jobs and events. A release that cannot follow this rule must
document a maintenance window and upgrade with all old servers stopped.

Sandbox resets (docs/protocol.md, "Admin sandboxes") run as `sandbox.reset`
jobs, which only servers that know resets claim. While an older replica is
still serving, its provisioning check does not see that job and can mark a
sandbox in the middle of a reset as failed: nothing stale is reused, but the
reset does not finish. Reset such a sandbox again once the rollout is done.

For a deployed replica set, keep the same Postgres, Redis event bus, shared
blob store, and installation identity. Replace one replica at a time in the
load balancer. Let it pass readiness and verify runner connections before
replacing the next one. Once a new migration commits, a previously serving old
replica can keep running, but a fresh process of that version will refuse to
start. Plan enough capacity to finish the rollout on the new version.

Browser tabs left open on the previous version notice the new server build
(the `x-orch-build` header, docs/protocol.md "REST API") and show "The app was
updated. Reload this tab." with a Reload button; they never reload by
themselves. During an update with several servers, the notice can show until
every server runs the same version.

## No rolling update for this release

Several servers (more than one Helm replica, or Compose on several hosts):
stop every server of the previous version before the first upgraded one
starts. This release cannot be rolled out one server at a time, whatever
[Startup and rolling updates](#startup-and-rolling-updates) allows for
others. The steps that need it:

- [Approvals to merge per team removed](#approvals-to-merge-per-team-removed);
- ["Require an approved review" removed](#require-an-approved-review-removed);
- [Web Push key](#web-push-key);
- [Limits running at once](#limits-running-at-once);
- [Sandboxes page: one place for isolation, images and caps](#sandboxes-page-one-place-for-isolation-images-and-caps);
- refusals in the Auto approval mode: a runner of this version must not reach a server of the previous one, which does not know its `action.refused` event and would refuse the runner's events from there on.

Each of these sections says what a server of the previous version would do
if it still ran. A single Compose or Helm server has nothing to do: it
restarts as a whole. A browser tab left open on the previous version notices
the new build and asks to reload.

## Settings copied from the environment

Sandbox sizes, limits, retention periods and similar behaviour moved from
the server's environment to settings stored in Postgres, one area at a time
(see [Installation settings](settings-store.md)). Keep your `.env` as it is:
the variables are listed under [Environment cleanup](#environment-cleanup).

While an area is still read from the environment, each start copies its
variables that differ from their default to the table
`installation_settings`, and keeps the copy in step with the environment.
When the server starts reading an area from the table, it imports these
values once, logs a warning that names the variables it took and the
settings page that now holds them, and records an audit event. From then on
those variables are ignored and can be removed.

If the copy fails, the server logs
`settings could not be imported from the environment` and starts anyway; the
next start tries again. With several servers, give each the same environment,
as before.

### Allowed hosts: `ORCH_EGRESS_ALLOWLIST`

The hosts restricted sandboxes may reach are the first area read from the
table: Settings › Network › Allowed hosts. The first start of this version
imports `ORCH_EGRESS_ALLOWLIST` once and logs
`settings imported from the environment` with the variable and its page.
The word `default` becomes the built-in list switched on, and the other
rules are kept, so sandboxes reach exactly what they reached before.
Until that import succeeds, the variable keeps deciding.

After the import, change the allowed hosts in the app. A value written
into the compose file or `.env` afterwards is ignored: each start logs
`environment variables ignored: their settings are changed in the app and
hold another value`, naming `ORCH_EGRESS_ALLOWLIST` and
`Settings › Network › Allowed hosts`. The variable is only read by
`restricted.yml`. A server first started in open mode imports the built-in
list, so turning on restricted egress later with an allowlist in the
environment needs that list set in the app too.

## Environment cleanup

The server's environment now holds only what belongs to hosting: addresses,
ports, the database, storage, Docker or Kubernetes, TLS, images and keys
([Environment reference](install.md#environment-reference)).
`deploy/compose/.env.example` lists those variables alone, and
`deploy/compose/.env.secrets.example` is a new starting point for the secrets
file. The other variables became a value built into the product, or a
setting changed in the app.

**Keep your env files as they are.** Nothing has to be done before or during
the upgrade: an env file the previous release started with starts this one.

- **Compose** still passes these variables, with the default its file
  always gave each one. The first start of this release therefore reads
  what the previous one read, an empty line of `.env` still means that
  default, and the entries keep taking precedence over the same names in
  the secrets file, as before. A default is never imported and logs
  nothing. Only `.env.example` got shorter.
- **A variable that became a setting** is imported once
  ([above](#settings-copied-from-the-environment)): the start-up log names
  it and the page that now holds it. After that it is ignored; if it still
  says something else than the setting, each start logs
  `environment variables ignored`, with the variable and its page.
- **A variable whose value is now built in** still applies if you had
  changed it, in this release and the next one. Each start then logs
  `environment variables deprecated`, with the names. The release after
  that ignores the variable.
- **A value that is not valid** is never applied, and in most cases no
  longer stops the server. For a setting that was not imported yet, the
  start logs an error, `environment variables refused`, with the variable,
  the page where the setting is saved and what applies instead. That is
  always the setting's default, where it is at least as strict as anything
  the value could have asked: for the allowed hosts, the built-in list alone
  when the value named it (`default`) or asked for everything (`*`); for
  the registries and Dockerfile builds, none; for the largest sandbox, the
  starting size. Nothing is stored for it. For a constant, or a setting
  imported at an earlier start, the start logs the warning
  `environment variables not valid`: the built-in value or the saved setting
  applies.
- **Five kinds of values still stop the server**, as they did before, while
  their setting was not imported yet. They decide where data goes, who may
  sign in or how sandboxes are isolated, and their default could be more
  open than what you asked:
  - `ORCH_MODEL_GATEWAY_ANTHROPIC_URL` and `ORCH_MODEL_GATEWAY_OPENAI_URL`
    that are not an address: the vendor's own address would receive what
    you meant for your gateway;
  - `ORCH_MODEL_GATEWAY_ONLY` that is not `true` or `false`;
  - `ORCH_SANDBOX_PROFILE` that is not `standard` or `hardened`;
  - `ORCH_SESSION_TTL_HOURS` that is not a whole number of hours: the
    default could keep people signed in longer;
  - an `ORCH_EGRESS_ALLOWLIST` with a rule that is not one, when the list
    replaced the built-in list (it has neither the word `default` nor a bare
    `*`): the built-in list could open hosts you had closed.

  One of the first four set to nothing (a Secret key that is present but
  not filled in) counts as a value that is not valid, as it did before.
  Compose and the chart never pass one empty when you set nothing.
  The error names the variable, the values it accepts and the page. The
  server stops before it imports anything, so correct the value or remove
  it, and start again. An installation that runs today holds none of these
  values, and after the import the variable is ignored whatever it says.

Once a start logs none of these messages for a variable, remove it from
`.env`. The new `.env.example` shows what remains.

| Variable                                   | Now      | Value, or where it is set                                                                    |
| ------------------------------------------ | -------- | -------------------------------------------------------------------------------------------- |
| `ORCH_MAX_USER_STREAMS`                    | Built in | 100 live streams per person                                                                  |
| `ORCH_MAX_TOKEN_STREAMS`                   | Built in | 32 live streams per API token                                                                |
| `ORCH_RUNNER_CHUNK_MAX_BYTES`              | Built in | 32 MiB per reassembled runner event                                                          |
| `ORCH_RUNNER_CHUNKS_TOTAL_BYTES`           | Built in | 64 MiB of reassembly for all runners                                                         |
| `ORCH_RUNNER_EVENT_LOG_MAX_BYTES`          | Built in | 256 MiB of buffered events per session                                                       |
| `ORCH_RUNNER_INBOUND_CONNECTION_BYTES`     | Built in | 16 MiB of waiting frames per runner                                                          |
| `ORCH_RUNNER_INBOUND_CONNECTION_FRAMES`    | Built in | 1024 waiting frames per runner                                                               |
| `ORCH_RUNNER_INBOUND_TOTAL_BYTES`          | Built in | 128 MiB of waiting frames for all runners                                                    |
| `ORCH_RUNNER_INBOUND_TOTAL_FRAMES`         | Built in | 16384 waiting frames for all runners                                                         |
| `ORCH_BROWSER_RELAY_MAX_FRAMES_PER_SECOND` | Built in | 20 live browser frames a second per stream                                                   |
| `ORCH_BROWSER_RELAY_MAX_BYTES_PER_SECOND`  | Built in | 8 MiB of live browser frames a second per stream                                             |
| `ORCH_RUNNER_CLOCK_SKEW_SECONDS`           | Built in | 300 seconds ahead for a runner clock                                                         |
| `ORCH_USAGE_ACCOUNTS_PER_DRIVER`           | Built in | 10 usage readings per person and agent                                                       |
| `ORCH_PUSH_SUBSCRIPTIONS_PER_USER`         | Built in | 10 browsers registered for push per person                                                   |
| `ORCH_SESSION_HISTORY_PAGE_MAX_BYTES`      | Built in | 4 MiB per page of session history                                                            |
| `ORCH_MODEL_GATEWAY_TOKEN_IDLE_SECONDS`    | Built in | 86400 seconds of idle life for a gateway token                                               |
| `ORCH_GITHUB_POLL_INTERVAL_SECONDS`        | Built in | 60 seconds between refreshes of a pull request without a webhook                             |
| `ORCH_STOP_TIMEOUT_SECONDS`                | Built in | 10 seconds before a stopping container is killed                                             |
| `ORCH_MONITOR_INTERVAL_MS`                 | Built in | 2000 ms between two readings of the sandbox states                                           |
| `ORCH_MAX_SESSIONS_PER_SANDBOX`            | Built in | 4 sessions sharing one sandbox                                                               |
| `ORCH_SANDBOX_ORPHAN_STOP_MINUTES`         | Built in | 30 minutes before a Docker runner without a server suspends its sandbox; never on Kubernetes |
| `ORCH_AGENT_STARTUP_TIMEOUT_MS`            | Built in | 30000 ms for an agent to start                                                               |
| `ORCH_AGENT_CANCEL_GRACE_MS`               | Built in | 15000 ms for a cancelled turn to finish                                                      |
| `ORCH_AGENT_DETACH_GRACE_MS`               | Built in | 2000 ms for a turn to finish when detaching                                                  |
| `ORCH_AGENT_STOP_GRACE_MS`                 | Built in | 3000 ms between SIGTERM and SIGKILL of an agent                                              |
| `ORCH_REPO_HEAD_LOOKUP`                    | Built in | On: a new project's default branch is read from its repository                               |
| `ORCH_TOOL_OUTPUT_INLINE_BYTES`            | Built in | 16384 bytes of tool output kept inline                                                       |
| `ORCH_BLOB_MAX_OBJECT_BYTES`               | Built in | 100 MiB per stored file                                                                      |
| `ORCH_ATTACHMENT_MAX_USER_COUNT`           | Built in | 200 attachments not sent yet per person                                                      |
| `ORCH_ATTACHMENT_MAX_USER_BYTES`           | Built in | 1 GiB of attachments not sent yet per person                                                 |
| `ORCH_ATTACHMENT_MAX_USER_TOTAL_COUNT`     | Built in | 10000 attachments kept per person                                                            |
| `ORCH_ATTACHMENT_UNREFERENCED_TTL_HOURS`   | Built in | 6 hours of life for an attachment never sent                                                 |
| `ORCH_SANDBOX_CPUS`                        | Setting  | Settings › Sandboxes › Size                                                                  |
| `ORCH_SANDBOX_MEMORY_MB`                   | Setting  | Settings › Sandboxes › Size                                                                  |
| `ORCH_SANDBOX_RESOURCE_MAX`                | Setting  | Settings › Sandboxes › Size                                                                  |
| `ORCH_SANDBOX_PIDS_LIMIT`                  | Setting  | Settings › Sandboxes › Size                                                                  |
| `ORCH_MAX_SANDBOXES`                       | Setting  | Settings › Sandboxes › Running at once                                                       |
| `ORCH_SANDBOX_IDLE_STOP_MINUTES`           | Setting  | Settings › Sandboxes › Stop when idle                                                        |
| `ORCH_SANDBOX_PROFILE`                     | Setting  | Settings › Sandboxes › Isolation                                                             |
| `ORCH_SANDBOX_ALLOWED_REGISTRIES`          | Setting  | Settings › Sandboxes › Project images                                                        |
| `ORCH_SANDBOX_DOCKERFILE_BUILDS`           | Setting  | Settings › Sandboxes › Project images                                                        |
| `ORCH_SESSION_TTL_HOURS`                   | Setting  | Settings › Sign-in › Stay signed in for                                                      |
| `ORCH_EGRESS_ALLOWLIST`                    | Setting  | Settings › Network › Allowed hosts                                                           |
| `ORCH_SESSION_HISTORY_MAX_BYTES`           | Setting  | Settings › Data › Storage limits                                                             |
| `ORCH_BLOB_MAX_SESSION_BYTES`              | Setting  | Settings › Data › Storage limits                                                             |
| `ORCH_BLOB_MAX_STORE_BYTES`                | Setting  | Settings › Data › Storage limits                                                             |
| `ORCH_ATTACHMENT_MAX_USER_TOTAL_BYTES`     | Setting  | Settings › Data › Storage limits                                                             |
| `ORCH_ATTACHMENT_REFERENCED_TTL_HOURS`     | Setting  | Settings › Data › Retention                                                                  |
| `ORCH_AUDIT_RETENTION_DAYS`                | Setting  | Settings › Data › Retention                                                                  |
| `ORCH_MODEL_USAGE_RETENTION_DAYS`          | Setting  | Settings › Data › Retention                                                                  |
| `ORCH_MODEL_GATEWAY_ONLY`                  | Setting  | Settings › Agents and models › Model access                                                  |
| `ORCH_MODEL_GATEWAY_ANTHROPIC_URL`         | Setting  | Settings › Agents and models › Providers                                                     |
| `ORCH_MODEL_GATEWAY_OPENAI_URL`            | Setting  | Settings › Agents and models › Providers                                                     |

Other changes to the example files and the deployment:

- `ORCH_FAKE_AGENT_ENABLED` and `ORCH_FAKE_SPEED` left the example file and
  compose no longer gives them a default. They are still read when set
  ([Fake agent](install.md#fake-agent)), so an installation that offers the
  fake agent keeps it.
- The GitHub App and agent credential variables are imported once
  ([below](#github-app-and-agent-credentials-of-the-environment)). A GitHub
  App that is incomplete or not valid no longer stops the server either: it
  is not used and not imported, and the start logs
  `the GitHub App of the environment was refused` as an error, with what is
  wrong. An agent credential variable left empty is read as not set.
- Variables retired by earlier releases stay ignored, each with its own
  start-up warning: `ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES` (the server
  learns from each image whether its runner supports orchestrator prompts),
  the [agent host variables](#agent-host-mode-removed), and the deprecated
  selectors `ORCH_EVENT_BUS` and `ORCH_BLOB_STORE`
  ([Blob store and event bus](#blob-store-and-event-bus)).
- The Vault and AWS Secrets Manager variables are described in
  [the install guide](install.md#keys-model-providers-and-secret-providers)
  instead of the example file. They are read as before.
- `ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS` may not exceed 1800 with Docker: a
  runner that cannot reach the server suspends its sandbox after 30
  minutes. An installation that had also raised
  `ORCH_SANDBOX_ORPHAN_STOP_MINUTES` keeps both values while that variable
  applies.
- **Sandbox variables that had to agree** no longer stop the server when
  they do not. A ceiling (`ORCH_SANDBOX_RESOURCE_MAX`) below the starting
  size is read as the starting size, resource by resource. Hardened
  isolation on Kubernetes without a kubelet `podPidsLimit` that covers a
  sandbox (`ORCH_KUBERNETES_POD_PIDS_LIMIT`) starts the server, which
  creates no hardened Pod until the limit is declared and logs
  `hardened sandboxes cannot start` as an error; Settings › Sandboxes
  refuses to save that combination.
- **The installer** writes `ORCH_SANDBOX_PROFILE` to a new `.env` only for
  `--sandbox-profile hardened`; the first start imports it.
- **Helm.** `server.fakeAgentEnabled`, `sandbox.orphanStopMinutes`,
  `sandbox.profile`, `sandbox.cpus`, `sandbox.memoryMiB`,
  `sandbox.resourceMax` and `sandbox.maxActive` left `values.yaml`. A values
  file that sets them still installs, and its values are passed to the
  server: the sandbox values are imported once into Settings › Sandboxes,
  and `sandbox.profile=hardened` still requires `sandbox.podPidsLimit`.
  When your values file is silent, the chart still writes these entries
  with their former defaults, as it always did, so that they keep taking
  precedence over the same names in `server.existingSecret`: a key of that
  Secret the chart used to mask does not start to apply. A default is never
  imported.

## Projects adding their own hosts

The policy's list of host patterns that projects could add ("Limit extra
egress hosts") becomes one choice: Settings › Network, "Projects can add
their own hosts". A migration
(`project-hosts-checkbox`) turns each stored policy as follows:

- No list: projects could add any host. Unchanged: the choice is on.
- An empty list: projects could add none. Unchanged: the choice is off.
- A list of patterns: the choice is **on**, and the list is removed. Projects
  can now add **any** host, not only those the patterns covered, to what
  their restricted sandboxes reach. A project whose hosts the list refused,
  and whose sessions were refused for it, starts again with those hosts.

An installation with a list of patterns must decide before or right after
the upgrade. To keep the narrowest behaviour, turn the choice off: projects
then add no host, and a project holding some is blocked until an
administrator removes them from its settings (Sandbox tab, "Extra egress
hosts"). Hosts every
project needs belong in Settings › Network › Allowed hosts. To keep the
patterns' meaning exactly, there is no setting any more: review the
projects' hosts (project settings, Sandbox tab, "Extra egress hosts")
instead.

The stored field keeps its name and accepts only `[]` in a request: a
script sending a list of patterns gets 400. During a rolling update, a
server of the previous version reads and writes the field as before; a
list it writes reads as "on" on this version.

## Projects set only their starting size

A project's sandbox size is now its starting CPU and memory alone, which may
also go above the workspace's, up to the workspace's automatic approval
maximum (Settings › Sandboxes › Size). The per-project caps other than the
starting size, its own automatic and approval maximums, disk and process
caps, no longer apply: the workspace's tiers and limits do, so a project that
lowered them now gets the workspace's values. A migration
(`project-starting-size`) removes them and keeps the starting size each
project actually had, read against the workspace's starting size at the time
of the upgrade; a saved value at or above it applied as the workspace's and
now inherits it.

During a rolling update, a server of the previous version may still save the
removed caps: this version ignores them and drops them at the next save. A
starting size it saves above the workspace's applies on this version, up to
the automatic maximum.

## One policy layer

The instance policy defaults (**Settings → Policy defaults**) are folded into
the organization's policy (**Settings → Policies**), which becomes the only
policy layer. The migration writes, for each field, the stricter of the two
values, so every project keeps the limits it had. Nothing needs to be done
before or after the upgrade.

What changes:

- The Policy defaults page is gone; its URL opens Policies.
- Sandbox tiers are set in Policies up to the installation ceiling
  (`ORCH_SANDBOX_RESOURCE_MAX`). They are no longer bounded by a second set of
  instance values.
- A session without a project follows the organization's policy. It used to
  follow the instance defaults only.
- `GET` and `PUT /api/settings/policy-defaults` keep answering for one
  release, as aliases of the organization's policy routes. Scripts should move
  to `/api/organizations/:id/policies`.

The migration stops, and the new version does not start, in one case: both
layers limit the extra egress hosts, and what the two lists both allow takes
more than the 100 rules a policy holds (a wildcard of one list can cover many
hosts of the other). The error names the number of rules. Nothing was
committed: the migrations of a start run in one transaction, so the database
is as it was and the previous version starts on it. Start the previous
version, shorten one of the two lists in Settings, then upgrade again. A list
of more than 100 rules is not written because a server of the previous
version, still running during a rolling update, could not read the policy.

During a rolling update, save policy changes once every server runs the new
version: a server of the previous version still writes the instance defaults,
which the new version no longer reads. Servers of the previous version that
are already running keep working once the migration has committed: they still
find their `instance_policy_defaults` table, and applying it on top of the
folded policy changes nothing.

Going back after the migration has committed is another matter. A new process
of the previous version does not start on the upgraded database: its migrator
refuses the migration it does not know, before it reads any policy. Follow
[Downgrade and recovery](#downgrade-and-recovery): stop every server, restore
the pre-upgrade backup of Postgres, storage and secrets, then start the
previous version. Policy changes saved after that backup are lost.

One difference can show after the fold. If `ORCH_SANDBOX_CPUS` or
`ORCH_SANDBOX_MEMORY_MB` was lowered below a tier the organization had already
saved, the saved value was silently capped by the new starting value; it now
applies as saved, still under the ceiling.

## GitHub App and agent credentials of the environment

Two things an operator used to configure only through variables are imported
into Postgres, sealed with `ORCH_ENVIRONMENT_KEY`, the first time a server of
this version starts:

| Variables                                                        | Become                                                                  |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `ORCH_GITHUB_*` (the GitHub App)                                 | A connection in **Settings → Source control**, with the same id         |
| `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | Organization accounts in **Settings → Agent accounts**, open to members |

Keep your `.env` and `.env.secrets` as they are for the upgrade. Each import
logs one warning that names what it took and where it lives now, and records
audit events. From then on those variables are ignored: the server never
edits your files, logs at each start that a variable still set is ignored,
and you can remove them once every server runs this version. When you
remove the `ORCH_GITHUB_*` variables, remove `ORCH_GIT_HOST=github` too if
your environment sets it: left alone, that selector no longer stops the
server, but each start logs that the GitHub App variables are not valid.
Removing an
imported connection or account in the app does not bring its variable back.

What stays the same: sessions without an account use the imported account as
they used the variable, the GitHub connection keeps its repository grants and
its webhook address (`POST /api/webhooks/github`), and no secret is logged or
stored in clear.

What changes:

- Use of the server's key is attributed to an organization account, so the
  organization's usage limits now also apply to chats without a project that
  bill it.
- The imported GitHub App is ordered like any other connection (the oldest
  first) when several serve the same repository. A connection you add later
  no longer takes precedence over it.

An import is skipped, with a warning at each start, and the variables keep
working: without `ORCH_ENVIRONMENT_KEY`; for the agent credentials, before the
first account exists; for the GitHub App, when `ORCH_GITHUB_API_URL` is not
the API address of `ORCH_GITHUB_HOST` ([GitHub](github.md), "Alternative:
environment variables"). If an import fails, or cannot take its lock within five seconds, the server
logs it, starts anyway on the variables, and tries again at the next start.
Servers that were already running stop serving an imported credential from
their own environment at the same moment: the import is recorded in Postgres
and read at each request.

Keep `ORCH_ENVIRONMENT_KEY` (or list it in `ORCH_ENVIRONMENT_PREVIOUS_KEYS`
when you change it): the imported secrets are sealed with it, as every secret
stored in Postgres is, and the variables no longer stand in for them.

To go back to an earlier version, restore the backup taken before the
upgrade, as for any downgrade: an earlier server reads the variables again and
does not expect the imported rows.

## Approvals to merge per team removed

The approvals a merge needs are now the organization's number
(**Settings → Source control**, Merge rules) and the project's own number (project settings),
the larger of the two. The number per team, which applied to every project a
team was granted on, is gone.

So that no project needs fewer approvals after the upgrade, the migration
`remove-team-approvals` first gives each project, as its own number, the
highest number of the teams granted on it, when that is more than the project
already asks for. A project whose teams asked for 3 keeps needing 3: you now
find that 3 in the project's settings, where its administrators can change
it. Projects without a team number are untouched. The migration writes no
audit event.

Several servers: stop them all first ([no rolling update for this release](#no-rolling-update-for-this-release)). A server of the
previous version can still try to save a number for a team, and the migration
takes an exclusive lock on `organizations`. A single Compose or Helm server
has nothing to do.

If a server of the previous version runs all the same, no requirement is
lost: its save of a team number fails instead of being stored and ignored,
and a settings save made at the very moment of the migration can fail once,
or make the new server fail its first start and succeed at the next.

What changes afterwards: granting a team on a project no longer raises the
approvals that project needs, and a team's number is no longer shown in the
settings or in the inheritance card. Set the number on the project, or
on the organization for all of them.

## "Require an approved review" removed

A project had two things that asked for a review before a merge: the number
"Approvals to merge", for every merge from the app, and the switch "Require
an approved review", for the agent's automatic merges only. The switch is
gone: the agent's automatic merges need the approvals to merge like every
other merge, and 0 means no review.

So that the projects that relied on the switch keep their review, the
migration `remove-approved-review-checkbox` sets "Approvals to merge" to at
least 1 in every project whose "Agent merges" is **Auto** and whose switch
was on (its default). Check these projects after the upgrade:

- their merge button now needs that approval too (one number for everyone);
  the merge control says "1 of 1 approvals · set by the project";
- to let the agent merge on its own again, set the project's "Approvals to
  merge" to None, if the organization asks for none either.

Several servers: stop them all first ([no rolling update for this release](#no-rolling-update-for-this-release)). A server of the
previous version reads a missing switch as on, and the migration takes an
exclusive lock on `projects`. A single Compose or Helm server has nothing to
do.

If a server of the previous version runs all the same, it fails on the safe
side. It cannot switch a project to Auto with the switch on, or turn the
switch on again, while the project asks for no approval to merge: that save
is refused, where it would otherwise store a requirement this version does
not apply. On a project in Auto that asks for no approval, it can wait for a
review this version does not ask for, and its saves of that project can be
refused. While the migration waits for its lock, reads of projects on that
server wait behind it.

Projects whose agent merges are **Ask** or **Off**, and projects in Auto with
the switch off, keep their number. A project switched to Auto later starts
with the number it has: with None, the agent merges without a review, and
the project's settings say so.

The policy checkbox "Require review before merging worker pull requests" is
now labelled "Require the git host to enforce review on the base branch". It
does what it did: the git host itself must require a review on the base
branch, which also covers merges made outside the app.

## Upgrading to one organization per deployment

Schedule a maintenance window, stop all old server replicas, and take a
[pre-upgrade backup](#back-up-first) before starting the new version. The
server consolidates organizations during startup. To recover the previous
organization data, restore the backup with the previous release as described
in [Downgrade and recovery](#downgrade-and-recovery).

Before merging several organizations, review the SAML providers scoped to
the oldest organization. After consolidation, a retained scoped provider can
link and sign in any enabled account other than an instance administrator,
including owners from the other organizations. SAML domain allowlists apply
to new account provisioning. Remove any scoped provider you would only trust
to authenticate members of the original organization. The migration logs the
IDs of the retained scoped providers and the number of newly enrolled accounts.

- The oldest organization survives. If creation times match, the lowest UUID
  wins. Projects and their data move with their existing IDs. Each account
  keeps its highest organization role, and accounts without a membership
  receive the member role. The surviving organization's policy applies to
  moved projects. Private project memberships and project budgets move with
  the projects, and usage totals are combined. The surviving organization
  keeps its retention policy. Any scheduled organization erasure is cleared.
- The migration discards organization-level configuration from the other
  organizations, including invitations, SSO and SCIM configuration,
  organization tokens, repository grants, webhooks, shared variables, exports,
  and organization and member budget limits. The startup log lists the
  surviving organization ID, the IDs and affected row counts of discarded
  organizations, and any scheduled erasure deadlines for those organizations.
  Recreate any configuration you still need in the surviving organization.
  Personal access tokens and project webhooks stay attached to their account
  or project.
- Review the startup log for project IDs and variable names whose secret
  references were removed. External references use an organization-specific
  provider namespace. Moved projects get unset entries for those references
  and formerly inherited variables so a same-named variable in the surviving
  organization cannot take their place. Reconfigure the variables you want
  the moved projects to use.
- Review repository grants for moved projects. Credential issuance records
  move with the projects so later grant removals can revoke matching tokens.
  During the maintenance window, revoke unexpired GitLab tokens covered only
  by discarded grants at GitLab. They remain valid until revocation or expiry.

Use **Organization** settings to edit the name and manage members, roles,
and invitations. API clients can read the deployment organization ID from
`GET /api/auth/me` and use it in existing organization-scoped routes. Remove
client calls that create, delete, switch, or leave organizations. Account
erasure, retention and exports remain available. Removing all organization
data requires removing the deployment.

## HTTP Host checks

Installations reached through a custom DNS name or public IP may need to
add that address to `ORCH_ALLOWED_HOSTS` before upgrading. Include each
client-facing name or literal that is outside the configured public origin
as a comma-separated entry. Direct loopback, private LAN and link-local IP
access continue to work with the defaults.
See [HTTP hosts and origins](install.md#http-hosts-and-origins).

## Blob store and event bus

`ORCH_S3_BUCKET` now selects the S3 blob store and `ORCH_REDIS_URL` the
Redis event bus; `ORCH_BLOB_STORE` and `ORCH_EVENT_BUS` are deprecated. An
explicit value of either still decides, with a warning when it contradicts
the bucket or the URL.

Before the upgrade, check the variables you leave unset:

- **Blob store.** Before, an unset `ORCH_BLOB_STORE` meant the local store
  even with a bucket set. The server protects that case: with a bucket and
  no `ORCH_BLOB_STORE`, it keeps the local store while the local directory
  holds blobs and S3 holds none, and logs a warning at each start. S3 is
  used once it holds objects, and on a fresh installation. To make the
  choice explicit, unset an unused `ORCH_S3_BUCKET`, or set
  `ORCH_BLOB_STORE=local`.
- **Moving to S3.** Copy the blob files to the bucket first (same keys,
  under `ORCH_S3_PREFIX`), then set `ORCH_BLOB_STORE=s3`. Removing a `local`
  override without moving the blobs leaves them on the disk: the server keeps
  using the local store only while S3 holds no object.
- **Event bus.** Before, an unset `ORCH_EVENT_BUS` meant the in-process bus
  even with a Redis URL set. Now a set `ORCH_REDIS_URL` selects Redis: the
  server must reach it to start, and logs which bus it uses. Unset an unused
  `ORCH_REDIS_URL` to stay in-process.

## Web Push key

Web Push no longer has its own key: the server seals its VAPID key with a
key derived from `ORCH_ENVIRONMENT_KEY`, and push is on whenever that key is
set. `ORCH_PUSH_ENCRYPTION_KEY` is only used once, to reseal the stored
key; a start-up warning says whether to keep it or remove it.

- Keep `ORCH_PUSH_ENCRYPTION_KEY` in the secrets file until a server has
  started with both it and `ORCH_ENVIRONMENT_KEY`: that start reseals the
  stored VAPID key with the derived key (log line "Web Push key resealed with
  the key derived from ORCH_ENVIRONMENT_KEY"), and browsers keep receiving
  notifications. Remove the variable only when the warning says it is no
  longer used. Without `ORCH_ENVIRONMENT_KEY`, Web Push is off and the
  warning says to keep the old key.
- Without the old key (or with a different value), the server cannot open
  the stored key. It generates a new VAPID pair and removes every browser
  subscription, which were bound to the old public key. Each user turns push
  notifications off and on again in Settings.
- Several servers: stop them all first ([no rolling update for this release](#no-rolling-update-for-this-release)). A previous
  server cannot open the resealed key, and one still serving can store a key
  sealed the old way; an upgraded server reseals such a key when it next
  needs it, but the old server answers 503 meanwhile.

## Sessions on older sandbox images

Changing a configured image selects it for new sandboxes. Existing Docker
containers and Kubernetes Pods keep their image and workspace. They can stay
running as the server rolls when the runner and server speak the same wire
protocol and the server still accepts the runner's configured transport.
On reconnect the runner resumes from the server's stored event
watermarks. New behavior that depends on a capability is available only to
runners that advertise support. The product version reported in `hello` is
diagnostic and independent from the protocol number.

When upgrading an installation with plaintext runner connections to `0.1.0`,
follow the [runner TLS transition](runner-tls.md#upgrade-existing-sandboxes)
before first startup. Keep compatibility mode during replacement of those
sandboxes and switch to required TLS once they have drained. If several
replicas share a runner endpoint, wait for the secure listener on every
replica before provisioning new sandboxes on that endpoint.

For a release that changes the wire protocol, finish or stop incompatible
sessions before the update and start them on the new sandbox image after it.
Check release notes for session changes beyond protocol compatibility, such as
the earlier [real-agent credential changes](real-agents.md#upgrading). Update
custom sandbox images to the target release's base for new provisioning.

## Agent host mode removed

The agent host execution mode, which ran the agent process in a separate
service outside the sandbox, is removed. Every session runs its agent in its
sandbox. If your installation never set `ORCH_AGENT_EXECUTION_MODE` or
enabled the `agent-host` Compose profile or Helm's `agentHost`, nothing
changes. Otherwise:

1. Before the upgrade, let the sessions that run on the agent host finish
   their turn, then stop the agent host service
   (`docker compose --profile agent-host stop agent-host`). A session that
   was in hosted mode must be recreated after the upgrade: its sandbox keeps
   the runner it was started with, which still expects the agent host.
2. Upgrade. The migration removes the mode from stored sessions, settings,
   commands and policies. It only changes data, so the rolling update above
   works: the mode's column and tables stay for the previous version's
   replicas, unused by this one,
   until a later release removes them. With Compose,
   `docker compose up -d --remove-orphans` removes the stopped `agent-host`
   container, which the new Compose file no longer defines. Helm removes the
   agent host Deployment; delete its Secret if nothing else uses it.
3. Remove `ORCH_AGENT_EXECUTION_MODE` and the `ORCH_AGENT_HOST_*` variables
   from your environment, and the `agentHost` block from your Helm values.
   Until then they are ignored, whatever their value, and the server logs
   one warning at startup that names those still set.

The organization policy "Limit agent execution modes"
(`allowedAgentExecutionModes`) goes with the mode: the migration removes it
from stored policies, the policies API refuses it like any unknown field, and
a stored policy that still has it (written by a replica of the previous
version during the update) is read without it.

## Limits running at once

The limits of sessions and sandboxes running at once leave the budgets
(Usage and budgets) and the policy ("Active sandboxes per user / per
project"): their one place is Settings › Sandboxes › Running at once, under
the server limit. Budgets keep tokens and costs. A migration
(`running-at-once`) moves each value, keeping the tightest where several
collapse into one:

| Before                                                                   | After (Settings › Sandboxes › Running at once) |
| ------------------------------------------------------------------------ | ---------------------------------------------- |
| Budget of the organization, concurrent sandboxes                         | Sandboxes in total                             |
| Budget of a member, concurrent sandboxes; policy, sandboxes per user     | Sandboxes per person                           |
| Budget of a project, concurrent sandboxes; policy, sandboxes per project | Sandboxes per project                          |
| Budget of the organization, concurrent sessions                          | Advanced · Sessions in total                   |
| Budget of a member, concurrent sessions                                  | Advanced · Sessions per person                 |

A limit set for one member or one project becomes the limit of every
person or project: one member capped at 1 sandbox caps everyone at 1. After
upgrading, open Settings › Sandboxes › Running at once: a moved value reads
"Set from the budgets and the policy when the server was upgraded", and a
refusal names the limit and that page. Empty means no limit.

These limits are now set by the server administrator, and count across the
installation (there is one organization per installation): an organization
administrator no longer sets them in the budgets or the policy.

Several servers: stop them all first ([no rolling update for this release](#no-rolling-update-for-this-release)). The concurrency
limits and their fields are gone from the budgets and the policy, so the
Usage and budgets and the Sandbox settings pages of one version cannot read
the other version's answers. A single Compose or Helm server has nothing to
do: it restarts as a whole (a browser tab left open on the previous version
shows "Unexpected response" on those two pages until it is reloaded).

Should a server of the previous version still run against the upgraded
database, it fails on the safe side: it no longer enforces the moved limits
(it still enforces the server limit, `sandboxes.maxRunning`), and its
attempt to save one fails, since the migration removes them from the
budgets and the policy and adds constraints that refuse a value there. Its
other budget and policy saves keep working.

## Sandboxes page: one place for isolation, images and caps

Settings › Sandboxes shows the isolation, the project image registries, the
Dockerfile builds and the process and disk caps in effect, the workspace
policy's included, and a save there replaces the policy's restriction only
when it says so. A server of the previous version answers this page without
those values: stop the old servers first ([no rolling update for this release](#no-rolling-update-for-this-release)), and
reload a tab left open.

## Policies page removed

Settings › Policies is gone: each field of the organization's policy is set
on the page of its subject, and the search of the settings finds it by its
old name too. `/settings/organization/policies` and
`/settings/policy-defaults` open Settings › Agents and models.

| Field of the former Policies page                          | Now                                          |
| ---------------------------------------------------------- | -------------------------------------------- |
| Allowed agents, allowed models, maximum approval mode      | Settings › Agents and models, "What may run" |
| Anonymous artifact links                                   | Settings › Data, "Public links"              |
| Sandbox size (the tiers)                                   | Settings › Sandboxes › Size                  |
| Disk and process caps                                      | Settings › Sandboxes, "Server limits"        |
| Require hardened sandboxes                                 | Settings › Sandboxes, "Isolation"            |
| Custom image registries, Dockerfile builds                 | Settings › Sandboxes, "Project images"       |
| Active sandboxes per user / per project                    | Settings › Sandboxes, "Running at once"      |
| Require restricted egress, hosts projects add, MCP servers | Settings › Network                           |
| Require review before merging, approvals to merge          | Settings › Source control, "Merge rules"     |

Nothing is migrated by this step. The policy API is unchanged:
`GET` and `PUT /api/organizations/:id/policies` (and their alias
`/api/settings/policy-defaults`) keep reading and replacing the whole
policy for scripts and API clients.

## Docker Compose

1. Back up the installation. Use the target release's Compose files in the
   existing installation directory. Keep the project name, env files, network
   names and volumes. Review and update any pinned sandbox image overrides.
2. Set `ORCH_VERSION` in `deploy/compose/.env` to the target version without
   its leading `v`. Run from `deploy/compose`, using the same profile or
   `-f` options on every command if your deployment uses an overlay.

   ```sh
   docker compose pull
   docker compose up -d --no-build --wait --wait-timeout 180
   ```

3. Check health and the server logs. Confirm that existing sessions reconnect
   and that a new session uses the selected sandbox image.

If you build from a checkout, rebuild after pulling an update with the same
Compose profiles you use. Include `--profile agents` if you use real agents.

The single-server stack has an interruption during recreation. For the
`multi` profile, first pull with the active profiles, then replace each of
`server` and `server-b` separately with
`docker compose --profile multi up -d --no-deps --no-build --wait <service>`.
Finish by bringing the whole profile up with `--no-build`. The sample profile
is for testing. Use your production load balancer's drain and health controls
for a production replica set.

## Helm

Download the chart archive for the target release and upgrade the existing
release with its reviewed values file. Keep its namespace and PVCs. Remove
old image overrides to use the packaged defaults, or update each override to
the target release in your registry.

```sh
version=0.1.0 # Set to the target release version.
helm upgrade trial "./orch-$version.tgz" --namespace orch-system \
  -f values.yaml --wait --timeout 10m
kubectl -n orch-system rollout status deployment/orch-trial
```

The supplied chart uses one replica and the `Recreate` strategy because the
default blob claim is ReadWriteOnce. Deployments with a custom rolling setup
and shared storage must follow the compatibility rule above. Keep the
previous values file and chart with the backup.

## Downgrade and recovery

Use the previous release with a matching pre-upgrade backup of Postgres,
storage and secrets. Stop all servers before restoring to avoid writes to the
partially restored installation. Updates made after the backup will be lost
on this recovery path. Helm rollback and switching an image tag revert the
deployment configuration only. Never remove migration ledger rows to get an
older server to start. An in-place image rollback requires explicit support
in the release notes for the schema and data written by the newer release.
