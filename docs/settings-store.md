# Installation settings

Behaviour an administrator changes in the app is stored in Postgres, in the
table `installation_settings`, instead of the server's environment. The
environment keeps what belongs to hosting: addresses, ports, the database,
storage, Docker and Kubernetes, TLS, images and keys.

The move happens one area at a time. This page describes the store, the
import that fills it from the environment, and how an area moves.

## The settings

`INSTALLATION_SETTINGS` in `packages/protocol/src/installation-settings.ts`
declares every setting: its key (`<area>.<name>`), its schema, its default,
the environment variable it replaces, and the settings page that shows it.
The default of a setting is the default its variable had.

| Area        | Settings                                                                                                                                                                                                                                       |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signIn`    | `signIn.sessionHours`                                                                                                                                                                                                                          |
| `sandboxes` | `sandboxes.defaultCpus`, `sandboxes.defaultMemoryBytes`, `sandboxes.resourceMax`, `sandboxes.pidsLimit`, `sandboxes.maxRunning`, `sandboxes.idleStopMinutes`, `sandboxes.isolation`, `sandboxes.imageRegistries`, `sandboxes.dockerfileBuilds` |
| `network`   | `network.allowedHosts`                                                                                                                                                                                                                         |
| `data`      | `data.sessionHistoryBytes`, `data.sessionFileBytes`, `data.fileStoreBytes`, `data.attachmentBytesPerUser`, `data.attachmentRetentionHours`, `data.auditRetentionDays`, `data.usageRetentionDays`                                               |
| `agents`    | `agents.gatewayOnly`, `agents.anthropicBaseUrl`, `agents.openaiBaseUrl`                                                                                                                                                                        |

Two values differ in shape from their variable:

- `sandboxes.resourceMax` is `null` when the largest sandbox is the starting
  size, which is what an unset `ORCH_SANDBOX_RESOURCE_MAX` means.
- `network.allowedHosts` is `{ builtIn, rules }`: whether the built-in list is
  included (the word `default` of `ORCH_EGRESS_ALLOWLIST`), and the rules
  added to it. A rule is stored as data (`host`, `wildcard`, `port`), as
  `parseEgressRule` returns it, not as text: a normalized host can be longer
  than what was written.

## The table

One row per setting that has a value; a setting without a row has its
default. `value` is JSON. `source` says where the value came from:

| Source        | Meaning                                                                                               |
| ------------- | ----------------------------------------------------------------------------------------------------- |
| `environment` | A copy of the environment variable, which still decides. The copy follows the variable at each start. |
| `imported`    | Taken from the variable when the setting's area started being read from the store. The row decides.   |
| `user`        | Saved in the app. The row decides.                                                                    |

`apps/server/src/settings/installation-settings-store.ts` reads and writes
it: `readInstallationSettings` returns every setting in one query (stored
value or default), `writeInstallationSetting` saves one from the app, and
`resetInstallationSetting` puts one back to its default. Nothing is cached:
a caller that needs settings and other rows in one view passes its
transaction. A stored value its schema refuses never fails a read; the
setting falls back to its default and is listed in `invalid`. Rows with a key
this build does not know are kept for the version that wrote them.

A save and a reset take the same lock as the import, in the caller's
transaction when it has one: the import reads the rows, decides, then writes,
and must not overwrite a value saved in between.

A second table, `installation_settings_imports`, has one row per area whose
values were taken from the environment for good (see below). Two of its rows
are not areas of settings: `agents.credentials` and `sourceControl.githubApp`
record that the agent credentials and the GitHub App of the environment were
imported as agent accounts and as a source control connection
([Upgrading](upgrade.md), "GitHub App and agent credentials of the
environment").

## The import at start-up

After the migrations, each server runs `runEnvironmentImport`
(`apps/server/src/settings/environment-import.ts`). For each setting it
compares the value the environment gives with the stored row:

1. A row with the source `user` or `imported` is never touched.
2. While the setting's area is not read from the store, the store mirrors
   the environment. A value that differs from the default is copied with the
   source `environment`, a copy is refreshed when the variable changes, and
   removed when the variable is back to its default. The server still runs
   with the environment's value, and the store gives the same one.
3. Once the area is read from the store, the value is taken one last time,
   with the source `imported`, and the area is marked as imported (a row of
   `installation_settings_imports`). The server records one
   `settings.environment_import` audit event and logs a warning that names
   each variable and the page that now holds its setting. The variable can be
   removed from the environment.
4. After that the area's variables are ignored, whether or not a setting has
   a row: a setting that moved at its default, or whose imported value was
   reset in the app, keeps its default. If a variable is still set to another
   value than the one in effect, each start logs a warning that names it.
5. The mark holds for every build. A server that still reads the
   configuration for a marked area (a rollback, the older servers of a
   rolling update) writes nothing for it: it runs with its environment, and
   the store keeps what the administrators decided for the next start of a
   newer build.

A value equal to the default is never stored. Compose passes every variable
with its default, so comparing with the default is also what tells a value
the operator chose from one that was not set.

Messages and the audit event name variables and settings, never values.

The values the import compares come from
`apps/server/src/config/legacy-environment.ts`. It reads the variables that
left the environment apart from the hosting configuration. A value that is
not valid is never applied or imported: until the setting's area is
imported the start logs an error (`environment variables refused`, naming
the variable, its page and what applies instead) and the setting's default
applies, which is never stored; afterwards the variable is ignored with a
warning (`environment variables not valid`). Where the default could be
more open than what was asked (a gateway address, model access, the
isolation of sandboxes, the login lifetime, an allowlist that replaced the
built-in list) the start is refused until the area is imported, as it was
before (`startUpRefusals`): the server stops before the import, so nothing
is stored and a corrected variable is read at the next start. The same file
holds the limits that became constants (see
[Upgrading](upgrade.md#environment-cleanup)).

The import never stops the server. Its transaction waits at most 5 seconds
for a lock and runs no statement longer than 10 seconds, so a session that
keeps a lock on the tables cannot hold the start. If the import fails, the
server logs a warning and starts; the environment stays in effect, and the
next start tries again. A reader of the store then still has the copy an
earlier start made. Several servers starting together take the same lock, and
the second finds nothing left to do.

## Moving an area to the store

Each area has a file in `apps/server/src/settings/areas/`. It declares
whether the area's readers read the store (`servedFromStore`) and how the
configuration gives the area's values (`fromConfig`). To move an area:

1. Replace the readers of the configuration values with
   `readInstallationSettings`.
2. Set `servedFromStore: true` in the area's file. The import then takes the
   values for good (rule 3 above).
3. Save from the app with `writeInstallationSetting`, and record a
   `settings.update` audit event in the same transaction.

Both steps 1 and 2 belong in one change: before it, the readers and the
store agree because the store mirrors the environment; after it, the store
decides. The registry and the other areas' files are not edited.

Areas move one at a time; each area file says whether it is served from the store.
