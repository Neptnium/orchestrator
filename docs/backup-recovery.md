# Backups and recovery

A backup directory contains a custom-format Postgres dump, a compressed
archive of the local blob volume and a checksum file. Together they preserve
accounts, projects, session history, attachments, artifacts and full tool
output stored in the blob volume. The backup covers data committed by
Postgres when the dump snapshot began. It can include extra unreferenced
blobs from writes that were still in progress. These scripts require
the local blob store (docs/upgrade.md, "Blob store and event bus"). S3 deployments need a separate backup of their
object store and database.

Keep the deployment configuration, environment encryption keys and external
credentials in a separate secure backup. The original encryption keys are
required to open restored secrets. Sandbox volumes, local agent conversations,
and unpushed workspace files are outside these backups. Push work you need
to retain or save it as an artifact.

## Create and keep backups

Run these commands from the repository root. Set `ORCH_BACKUP_DIR` in the
deployment environment to a directory on separate storage. Relative paths
are resolved from `deploy/compose`. The default is
`deploy/compose/backups`. Use a separate directory for each installation.

```sh
scripts/backup.sh
docker compose -f deploy/compose/docker-compose.yml --profile backup up -d backup
docker compose -f deploy/compose/docker-compose.yml logs backup
```

The scheduler runs at startup and waits `ORCH_BACKUP_INTERVAL_SECONDS`
(default `86400`) between attempts. Successful backups prune expired
directories matching the backup naming convention. Set
`ORCH_BACKUP_RETENTION_DAYS` to change the default of 14 days. The retention
check uses whole days and keeps the latest successful backup. A failed
attempt leaves existing backups in place. Copy completed backup directories
off the Docker host. Restrict access because they contain private data
and the database's authentication records.

The running server can continue to serve reads during a backup. A database
lock holds blob cleanup and operations that register new blob cleanup
intents until the archive finishes. Schedule large backups outside peak
write hours. If the lock cannot be acquired within 30 seconds, the attempt
fails and the scheduler retries at its next interval.

## Restore onto a fresh stack

1. Configure a new Compose deployment with empty Postgres and blob volumes.
   Use the same application release for the first boot and supply the
   original environment encryption keys. When restoring on the same host,
   choose a distinct Compose project, instance ID, sandbox network and HTTP
   port. Stop and remove the source's sandbox containers before you use the
   restored stack for its live sessions on that host.
2. Point `ORCH_BACKUP_DIR` at a trusted copy of the archive folder and run
   the command below while the server is stopped. Replace the sample name
   with the directory name printed by the backup job. Both scripts accept
   Compose options such as `--env-file` and `-p`. Restore starts Postgres
   and verifies the checksums before loading data.
3. Start the server and verify login, a saved session's timeline and at
   least one attachment, artifact or full tool output. Restored sessions
   whose sandboxes are missing end in a crashed state with their saved
   histories available. Start a new session to continue from pushed code.

```sh
scripts/restore.sh backup-20261213T100000Z-a1b2c3d4 -p recovery --env-file /path/to/restore.env
docker compose -f deploy/compose/docker-compose.yml -p recovery --env-file /path/to/restore.env up -d
```

Restore refuses a running server, a populated database or a nonempty blob
volume. After an interrupted restore, use fresh volumes for the next
attempt. Test the procedure periodically by restoring into an isolated
stack.

## Runner buffer and workspace loss

When a reconnected runner reports a lost buffer, the session history shows
**Recovering session** if its prepared workspace is still present. The same
session becomes ready again once the agent starts. Its saved timeline and
workspace files remain available. The agent starts a new conversation.
Project orchestrators receive a bounded excerpt of their recent history
with the first new prompt. A parent orchestrator is notified when a worker
becomes ready again after losing its buffer. Resend any work that was in
progress or still queued.

Buffer recovery uses the same runner handshake on Docker and Kubernetes.
It also works when the runner reconnects through another server because
the current runner connection is recorded in Postgres.

Docker reports a missing named volume explicitly when its container is
gone. Kubernetes reports a missing Pod as a disappeared sandbox. If a
connected runner loses its buffer and cannot verify its workspace, the
session ends on either provider. Read the saved history and start a new
session, or restart the project orchestrator. Local work lost with the
volume can only be recovered from copies you kept, such as a push or an
artifact.

The isolated test uses fake agents and local services, deliberately loses a
runner buffer and a sandbox volume, and restores a saved timeline and
attachment into a second Compose stack.

```sh
lockf -k /tmp/orch-e2e.lock scripts/e2e.sh --recovery
```
