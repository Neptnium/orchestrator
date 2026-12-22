# Install

## HTTP hosts and origins

The app, runner HTTPS, and metrics listeners accept the hostnames in
`ORCH_PUBLIC_ORIGIN`, `ORCH_INTERNAL_URL`, and `ORCH_RUNNER_SERVER_URL`, along
with `localhost`, the server's own hostname and the bundled Compose service
name `server`. Kubernetes probes from the bundled chart send `Host: localhost`.

Set `ORCH_ALLOWED_HOSTS` to a comma-separated list of additional bare DNS
names or IP literals, for example `dev.example.test,192.0.2.10,[2001:db8::10]`.
Hostnames are matched exactly after normalizing case, a trailing DNS dot,
and IPv6 spelling. Host matching ignores the request port and forwarded Host
headers. Literal loopback, RFC 1918 private IPv4, IPv4 link-local
(`169.254.0.0/16`), IPv6 unique-local (`fc00::/7`) and IPv6 link-local
(`fe80::/10`) addresses are permitted by default. This preserves direct LAN
access because a DNS-rebinding request still carries its DNS hostname in
Host even when it connects to a private address. [OWASP DNS rebinding guidance](https://wstg.owasp.org/latest/15-Client-side/19-DNS_Rebinding/)

Public IP literals and additional DNS names require an explicit origin or
allowlist entry. A rejected request or upgrade receives HTTP 421 with
configuration guidance. Each replica logs at most one refused Host
warning every ten seconds.

The preview listener accepts only canonical session and port hostnames
under the configured preview suffix. Its hosts belong on the preview
listener. Configure reverse proxies to preserve the incoming Host. Browser
mutations and upgrades still check the full `Origin` where supplied, using
`ORCH_PUBLIC_ORIGIN` or the direct connection's scheme, host, and port.

## Stream capacity

One person may hold 100 live streams open at once across server instances:
session, project board and notification event streams, live browser viewers
and preview WebSockets. Ordinary HTTP preview requests use the preview
relay's own bounded queue. One personal API token may hold 32 of them. A new
stream receives HTTP 429 at either limit. The first limit leaves room for
session, board, notification and viewer connections across many tabs, and a
single token can follow dozens of concurrent sessions. Both limits are built
in (see [Upgrading](upgrade.md#environment-cleanup) if your installation had
changed them).

## Sandbox capacity

**Settings → Sandboxes → Running at once** sets how much runs at the same
time, counted across the installation. The server limit caps the sandboxes
running at once on the server (5 by default). Under it, optional limits cap
the sandboxes in total, per person and per project, and, under Advanced, the
sessions open in total and per person. An empty limit adds no restriction.
These limits used to be set in the usage budgets and the organization's
policy ([upgrading](upgrade.md#limits-running-at-once)).

For multi-user installations, a per-person limit of about 80% of the server
limit (4 with the stock 5) keeps one person from taking every slot; a
per-project limit of 8 is a starting point for installations with a higher
server limit. The per-person limit counts the person's project-less
sandboxes too. Sleeping sandboxes are exempt until they wake. A wake refused
at capacity can be retried after a slot frees up.

## Docker Compose

Install Docker Engine or Docker Desktop with Compose 2.24 or newer, and have
OpenSSL available on the host. Pick a version from the
[GitHub releases](https://github.com/Neptnium/orchestrator/releases) and run:

```sh
version=0.1.0
curl -fLO "https://github.com/Neptnium/orchestrator/releases/download/v$version/orch-compose-$version.tar.gz"
mkdir orch-release
tar -xzf "orch-compose-$version.tar.gz" -C orch-release
cd orch-release
bash scripts/install.sh --version "$version"
```

Add `--sandbox-profile hardened` to choose hardened sandboxes on first
install: the first start takes it as the isolation of new sandboxes. To
change it afterwards, use **Settings → Sandboxes → Isolation**. See
[isolation profiles](docker.md#isolation-profiles) and the
[rootless and user namespace setup](docker.md#linux-daemon-isolation).

The installer pulls the tagged images from GHCR, waits for readiness, and
prints the app URL (normally `http://localhost:8080`). A fresh release bundle
defaults to its own version if `--version` is omitted. Enable the agents
image with `COMPOSE_PROFILES=agents bash scripts/install.sh --version "$version"`.
For standalone Compose commands, set `ORCH_VERSION` in `deploy/compose/.env`
and run `docker compose up -d --no-build --pull missing` from that directory.
Add `-f docker-compose.yml -f restricted.yml` before `up` to include the
released egress proxy. See [Upgrading](upgrade.md) before changing versions.

To develop from a checkout, install the Buildx plugin and run
`bash scripts/install.sh` with `ORCH_VERSION` unset and absent from the
Compose settings. The installer then builds the images from the working tree.

On a fresh installation the installer writes a random PostgreSQL password to
`deploy/compose/.env` and a base64-encoded 32-byte `ORCH_ENVIRONMENT_KEY` to
`.env.secrets` at the repository root. It creates both files with mode 600
and keeps existing files. The key encrypts project environment values,
source control credentials and the internal runner CA signing key. Back it
up alongside your database.

For a fresh Linux Docker Engine install, the installer sets `ORCH_DOCKER_GID`
to the group that owns `/var/run/docker.sock` so the socket proxy can open it.
Docker Desktop defaults to group `0`. Set `ORCH_DOCKER_GID` in the environment
to override detection on a fresh install. For an existing Linux Engine
installation, set it in `deploy/compose/.env` using the output of
`stat -Lc '%g' /var/run/docker.sock`, then rerun the installer.

You can set `ORCH_HTTP_PORT` and `ORCH_PUBLIC_ORIGIN` in `deploy/compose/.env`
and rerun the installer. The default published port listens on the Docker host's
interfaces. Set `ORCH_COOKIE_SECURE=true` when you configure an HTTPS reverse
proxy and see the [server's request policy](../apps/server/README.md#http-request-policy).

If `deploy/compose/.env` already exists, the installer uses the existing
configuration. On those installations `--version` overrides `ORCH_VERSION`
for the current run. Set `ORCH_VERSION` in the settings file to keep the
selection for later runs. To enable encryption on an older install or restore a key
from backup, follow the [encryption key guide](../README.md#encryption-key).
To keep existing sandboxes connected while upgrading, follow
[Runner channel TLS](runner-tls.md) before restarting the server.
For a fresh install with a custom `ORCH_SECRETS_FILE`, export the path before
running the installer and keep that setting for later Compose commands.
Relative paths are resolved from `deploy/compose`.

On the first visit, enter the one-time setup token and choose the admin
credentials. Find the token with:

```sh
cd deploy/compose
docker compose logs server | grep 'FIRST-RUN SETUP'
```

That token grants access to the first-run setup page. Keep the logs private
and complete setup before making the instance public. With the Compose
`multi` profile, check both `server` and `server-b` logs for the
`FIRST-RUN SETUP` line. The replica that issued the shared token prints it.

## Kubernetes with Helm

Use Kubernetes 1.30 or newer, Helm 4, and a ReadWriteOnce storage
provisioner for the server's blobs. Download the chart for your chosen
release. Its `appVersion` pins the server and sandbox images to that version.

```sh
version=0.1.0
curl -fLO "https://github.com/Neptnium/orchestrator/releases/download/v$version/orch-$version.tgz"
```

To deploy directly from a checkout, use `deploy/helm` as the chart path and
set `server.image` to an image built from `images/server/Dockerfile` and pushed
to a registry the cluster can pull from. Packaged charts also accept image
overrides for mirrors and digests.

### Database and application Secrets

Create the release namespace first. Provision a PostgreSQL database and make
a Kubernetes Secret in that namespace with its complete connection URL in
the `ORCH_DATABASE_URL` key. Include any TLS parameters your database requires
and percent-encode reserved characters in credentials. For example, take the
URL from a protected file containing only the URL:

```sh
kubectl create namespace orch-system
kubectl -n orch-system create secret generic orch-db \
  --from-file=ORCH_DATABASE_URL=/secure/path/database-url
```

Provide `ORCH_ENVIRONMENT_KEY` or a supplied CA for the internal runner
listener. The key and other server settings, such as admin and Git provider
credentials, go in an existing Secret with keys matching the server's
environment variable names. To create a fresh environment key directly in
an application Secret:

```sh
openssl rand -base64 32 | tr -d '\n' |
  kubectl -n orch-system create secret generic orch-app \
    --from-file=ORCH_ENVIRONMENT_KEY=/dev/stdin
```

Use the same key on upgrades and restore it with database backups. If you
update a Secret consumed through environment variables, restart the server
Deployment after the Secret update. TLS and registry credentials are also
referenced by Secret name. Keep the credentials themselves in the cluster
or your secret manager.

### Install the chart

With the two Secrets above, this installs release `trial`:

```sh
helm upgrade --install trial "./orch-$version.tgz" --namespace orch-system \
  --set-string server.existingSecret=orch-app \
  --set-string database.existingSecret=orch-db \
  --wait --timeout 10m
kubectl -n orch-system port-forward svc/orch-trial 3000:3000
```

Open `http://localhost:3000`. Use `kubectl -n orch-system logs
deployment/orch-trial` to find the first-run token if you did not seed the
admin account.

The server runs one replica and uses its local blob store on a persistent
claim. Set `server.blobs.storageClass` and `server.blobs.size` for the
managed claim, or pass `server.blobs.existingClaim` to use your own.
The managed claim survives chart uninstall. Reuse it with
`server.blobs.existingClaim` if you reinstall. Tune `server.resources` for
your deployment.

### Bundled PostgreSQL

For a single-instance database, enable `postgresql.enabled`. The bundled
subchart runs PostgreSQL 17 with a persistent claim. It listens on
`orch-<release>-db:5432` inside the release namespace. Use that host in the
database URL when you create the Secret. For release `trial`, the URL uses
`orch-trial-db:5432`, with default user and database both `orch`. Create a
Secret containing the database password under `POSTGRES_PASSWORD` and pass
its name through `postgresql.auth.existingSecret`. The same Secret may
contain the server's URL as well:

```sh
kubectl -n orch-system create secret generic orch-db \
  --from-file=ORCH_DATABASE_URL=/secure/path/bundled-database-url \
  --from-file=POSTGRES_PASSWORD=/secure/path/postgres-password
```

Use this command in place of the external database Secret command during
setup. Add the following values to your install:

```yaml
postgresql:
  enabled: true
  auth:
    existingSecret: orch-db
```

The password Secret and URL must agree. Set `postgresql.auth.user` and
`postgresql.auth.database` before first initialization if you want to change
either default. Set `postgresql.persistence.storageClass`,
`postgresql.persistence.size`, and `postgresql.resources` for your cluster.
For an external database, leave `postgresql.enabled` false and supply its URL
using the same `database.existingSecret` reference.

### Kubernetes sandboxes

For hardened sandboxes, set `sandbox.podPidsLimit` to the kubelet's
configured limit (at most the processes of one sandbox, 512 by default),
then choose hardened isolation in **Settings → Sandboxes → Isolation**. Set `sandbox.userNamespaces=true` on clusters whose
nodes, runtime and storage support pod user namespaces.

Enable the Kubernetes provider for session provisioning. The chart deploys
the API and web UI with `sandbox.enabled` off by default.

The packaged chart uses the sandbox images from the release. For the source
chart, build and publish the sandbox image from the same revision using
`docker build --target runtime -f images/sandbox/Dockerfile`, and set
`sandbox.image` to its registry reference. Enable the provider in your values:

```yaml
sandbox:
  enabled: true
```

The default sandbox namespace is the release namespace. For a separate
namespace, create it before the Helm install and set `sandbox.namespace`.
Helm places a namespaced Role and RoleBinding there for the server service
account. The sandbox Pods reach the runner TLS listener on port 3443 through
the server's ClusterIP service.
Use a policy-capable CNI that preserves their source IP on that path and
provides access to cluster DNS. The provider creates workspace claims
using `sandbox.storageClass` and `sandbox.volumeMiB`. Set
`sandbox.egressCidrs` for any additional destinations the runners need to
reach. See the [provider details](https://github.com/Neptnium/orchestrator/blob/3ece11848eeb6dba197bea8de42c363f87d25ece/docs/kubernetes.md)
for network and storage requirements, including node-level PID limits.

Size the workload in the app, under **Settings → Sandboxes** (the chart's
former `sandbox.cpus`, `sandbox.memoryMiB`, `sandbox.resourceMax`,
`sandbox.maxActive` and `sandbox.profile` are imported once when a values
file still sets them, see [Upgrading](upgrade.md#environment-cleanup)). If
you supply `sandbox.instanceId`, keep it stable and unique
among releases sharing the sandbox namespace. Override `sandbox.agentsImage`
to supply your own image built with the `agents` target. Configure pull
credentials for private server images through `server.imagePullSecrets`.
Sandbox image pulls use the sandbox namespace's default service account;
configure its pull credentials separately if required.

### Ingress

Enable ingress on the same host for the web app, API, WebSocket and SSE
routes. Set the ingress controller class, public host and existing TLS
Secret in the release namespace:

```yaml
ingress:
  enabled: true
  className: nginx
  host: app.example.com
  tlsSecret: orch-tls
```

Apply your configuration with `helm upgrade --install ... -f values.yaml`.
The chart sets the public origin and cookie security from ingress TLS.
If TLS terminates outside this Ingress, set `server.publicOrigin` to the
browser-facing HTTPS origin. Use `ingress.annotations` for
controller-specific stream timeouts and buffering settings. Verify that
the controller forwards WebSocket upgrades and supports long-lived SSE
connections.

For per-client login limits, set `ORCH_TRUSTED_PROXIES` in the Secret named by
`server.existingSecret`. Use a comma-separated list of the ingress controller's
peer IP addresses as seen by the server, or dedicated CIDRs covering only
those peers. Keep sandbox Pods and gateways shared with untrusted clients
outside the trusted ranges. Configure the controller to overwrite
`X-Real-IP` with a single verified client IP. By default, login attempts
through the same proxy share its quota. Restart the server after changing the
Secret. See the [server's request policy](../apps/server/README.md#http-request-policy).

### Chart checks

Run `bash deploy/helm/tests/test.sh` with Helm v4.3.1. The checks lint and
render both database modes against Kubernetes 1.30.0 and compare the
manifests with the committed snapshots. After an intentional manifest
change, use `bash deploy/helm/tests/test.sh --update` and review the diff.
CI logs a skip when its runner has no Helm binary.

## Environment reference

The environment holds what belongs to hosting: addresses, ports, the
database, storage, Docker or Kubernetes, TLS, images and keys. Behaviour an
administrator changes is set in the app, under Settings: sandbox sizes and
limits, retention, the hosts sandboxes may reach, model access, how long a
login lasts. An installation upgraded from an earlier release keeps its env
file: see [Upgrading](upgrade.md#environment-cleanup).

Where a variable is written depends on the deployment. The tables below give
it in the column "Set in":

- **`.env`**: `deploy/compose/.env`, which you start from
  `deploy/compose/.env.example`. Compose reads these variables itself or
  passes them to the server.
- **secrets file**: `.env.secrets`, loaded into the server only, as it is
  (see [Secrets file](#secrets-file)). Any server variable that the compose
  file does not pass goes there.
- **compose** or **image**: set by the compose files or the images. Nothing
  to write, unless you run the server yourself.
- **chart**: set by the Helm chart from its values. With Helm, any other
  server variable goes in the Secret named by `server.existingSecret`.

After a change, recreate the server with `docker compose up -d` from
`deploy/compose`: a restart keeps the old environment.

### Secrets file

The server reads its keys and credentials from one file, `.env.secrets` at
the repository root by default (`ORCH_SECRETS_FILE` in `.env` names another
path, relative to `deploy/compose`). Compose loads it into the server only:
no other service and no sandbox sees it. Start from
`deploy/compose/.env.secrets.example`, keep the file out of version control
and give it mode 600:

```sh
cp deploy/compose/.env.secrets.example .env.secrets && chmod 600 .env.secrets
```

`scripts/install.sh` creates the file with a new `ORCH_ENVIRONMENT_KEY` on a
fresh installation. That key encrypts the secrets stored in the database
(project and organization variables, source control connections, the runner
CA signing key) and turns Web Push on. Generate it once with
`openssl rand -base64 32`, and back it up with the database: a lost key
cannot be recovered. The [encryption key guide](../README.md#encryption-key)
covers adding a key to an existing installation and rotating it.

A variable that the compose file passes from `.env` is not read from the
secrets file: the compose file's own entry takes precedence.

### First administrator

Leave `ORCH_ADMIN_EMAIL` and `ORCH_ADMIN_PASSWORD` unset to create the first
administrator in the browser. While no account exists, the server prints a
one-time setup token in its logs at each start (the line with
`FIRST-RUN SETUP`), valid for one hour, and the web app asks for it.

For an automated installation, set both variables in `.env`. The account is
then created on the first start if it does not exist, and no setup token is
printed. The password only seeds that first start: change it afterwards in
the app, or with the `reset-admin-password` command (see the
[README](../README.md)). If only one of the two is set, compose fills in the
other with its former default (`admin@example.com`, or the placeholder
`change-me-now`, which the server asks you to change).

### Installation

| Variable           | Default        | Set in        | What it does                                                                                 |
| ------------------ | -------------- | ------------- | -------------------------------------------------------------------------------------------- |
| `ORCH_APP_SLUG`    | `orchestrator` | `.env`        | Name of the stack: compose project, containers, networks and volumes                         |
| `ORCH_VERSION`     | empty          | `.env`        | Release whose images are pulled, without the leading `v`. Empty builds from the checkout     |
| `COMPOSE_PROFILES` | none           | `.env`        | Optional services: `agents`, `backup`, `multi`                                               |
| `ORCH_INSTANCE_ID` | the slug       | `.env`, chart | Label on every Docker or Kubernetes resource the installation owns; the same on every server |

### Web address and HTTP

| Variable               | Default    | Set in        | What it does                                                                               |
| ---------------------- | ---------- | ------------- | ------------------------------------------------------------------------------------------ |
| `ORCH_HTTP_PORT`       | `8080`     | `.env`        | Host port of the web app and API                                                           |
| `ORCH_PUBLIC_ORIGIN`   | empty      | `.env`, chart | Public URL when the server is behind a reverse proxy                                       |
| `ORCH_COOKIE_SECURE`   | `false`    | `.env`, chart | Adds `Secure` to the login cookie: `true` when people reach the app over HTTPS             |
| `ORCH_TRUSTED_PROXIES` | empty      | `.env`        | Reverse proxies allowed to pass the client address, as IP addresses or CIDR ranges         |
| `ORCH_ALLOWED_HOSTS`   | empty      | `.env`        | Extra host names the server answers to ([HTTP hosts and origins](#http-hosts-and-origins)) |
| `ORCH_LOG_LEVEL`       | `info`     | `.env`        | `debug`, `info`, `warn` or `error`, for the server, the runners and the egress proxy       |
| `ORCH_LISTEN_HOST`     | `0.0.0.0`  | chart         | Address the server binds to                                                                |
| `ORCH_LISTEN_PORT`     | `3000`     | image, chart  | Port the server binds to                                                                   |
| `ORCH_WEB_DIST`        | `/app/web` | image, chart  | Folder of the built web app                                                                |

### Dev-server previews

See [Dev-server previews](preview.md).

| Variable                   | Default     | Set in        | What it does                                      |
| -------------------------- | ----------- | ------------- | ------------------------------------------------- |
| `ORCH_PREVIEW_PORT`        | `3101`      | `.env`, chart | Listener and host port of previews                |
| `ORCH_PREVIEW_BIND_HOST`   | `127.0.0.1` | `.env`        | Host address the preview port is published on     |
| `ORCH_PREVIEW_HOST`        | empty       | `.env`, chart | Wildcard DNS suffix for remote access to previews |
| `ORCH_PREVIEW_PUBLIC_PORT` | empty (443) | `.env`        | External HTTPS port of the preview proxy          |

### Administrator and database

| Variable                 | Default         | Set in         | What it does                                                                 |
| ------------------------ | --------------- | -------------- | ---------------------------------------------------------------------------- |
| `ORCH_ADMIN_EMAIL`       | unset           | `.env`         | Creates the administrator at the first start ([above](#first-administrator)) |
| `ORCH_ADMIN_PASSWORD`    | unset           | `.env`         | Password of that administrator, used at the first start only                 |
| `ORCH_POSTGRES_USER`     | `orch`          | `.env`         | User of the bundled Postgres                                                 |
| `ORCH_POSTGRES_PASSWORD` | `change-me-too` | `.env`         | Its password. Change it before exposing the server                           |
| `ORCH_POSTGRES_DB`       | `orch`          | `.env`         | Its database                                                                 |
| `ORCH_DATABASE_URL`      | required        | compose, chart | Postgres connection string. Compose builds it from the three variables above |

### Docker and sandbox images

See [Docker sandboxes and socket proxy](docker.md).

| Variable                              | Default                       | Set in        | What it does                                                                             |
| ------------------------------------- | ----------------------------- | ------------- | ---------------------------------------------------------------------------------------- |
| `ORCH_DOCKER_GID`                     | `0`                           | `.env`        | Group owning the Docker socket: `0` on Docker Desktop                                    |
| `ORCH_DOCKER_SOCKET_SOURCE`           | `/var/run/docker.sock`        | `.env`        | Socket path, for rootless Docker                                                         |
| `ORCH_DOCKER_SOCKET_USER`             | `65534:<gid>`                 | `.env`        | User of the socket proxy (`0:0` with rootless Docker)                                    |
| `ORCH_DOCKER_SOCKET_USERNS_MODE`      | empty                         | `.env`        | `host` when the daemon remaps user namespaces                                            |
| `ORCH_SANDBOX_NETWORK`                | `<slug>-sandboxes`            | `.env`        | Docker network the sandboxes join                                                        |
| `ORCH_SANDBOX_RESTRICTED_NETWORK`     | `<slug>-sandboxes-restricted` | `.env`        | Internal network of sandboxes in restricted egress mode                                  |
| `ORCH_SANDBOX_IMAGE`                  | built locally, or the release | `.env`, chart | Base sandbox image                                                                       |
| `ORCH_SANDBOX_AGENTS_IMAGE`           | built locally, or the release | `.env`, chart | Image with the real agent CLIs                                                           |
| `ORCH_SANDBOX_IMAGE_PREFIX`           | `orch`                        | `.env`        | Prefix of the locally built image names, for a second installation on one host           |
| `ORCH_SANDBOX_PROVIDER`               | `docker`                      | chart         | `docker` or `kubernetes`                                                                 |
| `ORCH_DOCKER_HOST`                    | `tcp://socket-proxy:2375`     | compose       | Docker API the server talks to                                                           |
| `ORCH_RUNNER_SERVER_URL`              | derived                       | `.env`, chart | URL runners dial from inside a sandbox                                                   |
| `ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS` | `180`                         | `.env`        | Wait for a new runner to connect, for slow image pulls. At most 1800 with Docker         |
| `ORCH_SANDBOX_SUSPEND_ON_SHUTDOWN`    | by topology                   | `.env`, chart | Whether a deliberate stop suspends sandboxes: `all` with one server, `none` with several |

### Network egress

Restricted egress is the overlay `restricted.yml`
([Network egress](docker.md#network-egress)). The hosts sandboxes may reach
are set in the app, under Settings › Network.

| Variable                        | Default                            | Set in  | What it does                                               |
| ------------------------------- | ---------------------------------- | ------- | ---------------------------------------------------------- |
| `ORCH_EGRESS_PRIVATE_NETWORKS`  | empty                              | `.env`  | Private networks the egress proxy may connect to, as CIDRs |
| `ORCH_EGRESS_MODE`              | `open`                             | compose | `restricted` with the overlay                              |
| `ORCH_EGRESS_PROXY_URL`         | `http://egress-proxy:3128`         | compose | Proxy address given to sandboxes                           |
| `ORCH_EGRESS_TOKEN_FILE`        | `/var/lib/orch/egress/proxy-token` | compose | Credential file shared by the server and the proxy         |
| `ORCH_EGRESS_SERVER_URL`        | `http://server:3000`               | compose | Server address as the proxy sees it                        |
| `ORCH_EGRESS_PROXY_PORT`        | `3128`                             | compose | Port of the proxy                                          |
| `ORCH_EGRESS_PROXY_LISTEN_HOST` | `0.0.0.0`                          | compose | Address the proxy binds to                                 |

### Runner connection

See [Runner channel TLS](runner-tls.md).

| Variable                   | Default    | Set in        | What it does                                             |
| -------------------------- | ---------- | ------------- | -------------------------------------------------------- |
| `ORCH_RUNNER_TLS_MODE`     | `required` | `.env`        | `required`, `compatibility` (during an upgrade) or `off` |
| `ORCH_RUNNER_TLS_PORT`     | `3443`     | `.env`, chart | Internal port of the runner listener                     |
| `ORCH_RUNNER_CA_CERT_FILE` | unset      | secrets file  | Your own CA certificate, as a file path                  |
| `ORCH_RUNNER_CA_KEY_FILE`  | unset      | secrets file  | Its key, as a file path                                  |
| `ORCH_RUNNER_CA_CERT`      | unset      | secrets file  | The same certificate as inline PEM                       |
| `ORCH_RUNNER_CA_KEY`       | unset      | secrets file  | The same key as inline PEM                               |

### File storage and several servers

See [Several servers](docker.md#several-servers).

| Variable                    | Default               | Set in       | What it does                                                       |
| --------------------------- | --------------------- | ------------ | ------------------------------------------------------------------ |
| `ORCH_REDIS_URL`            | unset                 | `.env`       | Redis of the event bus. Setting it selects Redis                   |
| `ORCH_S3_BUCKET`            | unset                 | `.env`       | Bucket of the file store. Setting it selects S3-compatible storage |
| `ORCH_S3_REGION`            | `us-east-1`           | `.env`       | Signing region (`auto` for R2)                                     |
| `ORCH_S3_ENDPOINT`          | empty (AWS)           | `.env`       | Endpoint of MinIO, R2 and others                                   |
| `ORCH_S3_ACCESS_KEY_ID`     | empty                 | `.env`       | Key id. Empty uses the AWS default credential chain                |
| `ORCH_S3_SECRET_ACCESS_KEY` | empty                 | `.env`       | Secret key                                                         |
| `ORCH_S3_FORCE_PATH_STYLE`  | on with an endpoint   | `.env`       | Path-style addressing                                              |
| `ORCH_S3_PREFIX`            | empty                 | `.env`       | Key prefix in the bucket, ending with `/`                          |
| `ORCH_BLOB_DIR`             | `/var/lib/orch/blobs` | image, chart | Folder of the local file store                                     |
| `ORCH_INTERNAL_URL`         | derived               | compose      | How the other servers of the installation reach this one           |
| `ORCH_MULTI_HTTP_PORT`      | `8081`                | `.env`       | Load balancer port of the `multi` test profile                     |

### Keys, model providers and secret providers

| Variable                                       | Default              | Set in       | What it does                                                                                                                   |
| ---------------------------------------------- | -------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `ORCH_SECRETS_FILE`                            | `../../.env.secrets` | `.env`       | Path of the [secrets file](#secrets-file)                                                                                      |
| `ORCH_ENVIRONMENT_KEY`                         | unset                | secrets file | Key that encrypts the secrets stored in the database                                                                           |
| `ORCH_ENVIRONMENT_PREVIOUS_KEYS`               | unset                | secrets file | Former keys during a rotation, separated by commas                                                                             |
| `ORCH_MODEL_GATEWAY_ANTHROPIC_API_KEY_<ALIAS>` | unset                | secrets file | Key of an Anthropic provider whose Credential alias is `<ALIAS>`: `ORCH_MODEL_GATEWAY_ANTHROPIC_API_KEY_EU` for the alias `EU` |
| `ORCH_MODEL_GATEWAY_OPENAI_API_KEY_<ALIAS>`    | unset                | secrets file | Key of an OpenAI provider whose Credential alias is `<ALIAS>`: `ORCH_MODEL_GATEWAY_OPENAI_API_KEY_EU` for the alias `EU`       |
| `ORCH_MODEL_GATEWAY_VERTEX_SERVICE_ACCOUNT`    | unset                | secrets file | Service account of Vertex AI, as a JSON document. With a Credential alias, the same name followed by `_<ALIAS>`                |
| `ORCH_MODEL_GATEWAY_AZURE_API_KEY`             | unset                | secrets file | Key of Azure OpenAI. With a Credential alias, the same name followed by `_<ALIAS>`                                             |
| `ORCH_MODEL_CATALOG_REFRESH_HOURS`             | `24`                 | secrets file | Hours between two refreshes of the models an agent account offers                                                              |

The model providers are chosen in the app, under Settings › Agents and
models; their keys stay here. A provider's **Credential alias** on that
page is the suffix of its variable: capital letters, digits and `_`, so the
alias `EU` reads `ORCH_MODEL_GATEWAY_ANTHROPIC_API_KEY_EU`. The Anthropic
and OpenAI names without a suffix are not read: a provider at another
address than the server default needs an alias, and the default route uses
the API keys people and the organization add in the app, under Settings ›
Agent accounts. See [Real agents](real-agents.md).

Project and organization variables can also be read from an external secret
provider instead of the database. Its settings go in the secrets file:

| Variable                  | Default  | What it does                                                             |
| ------------------------- | -------- | ------------------------------------------------------------------------ |
| `ORCH_VAULT_ADDR`         | unset    | Base URL of HashiCorp Vault. Setting it enables the Vault KV v2 provider |
| `ORCH_VAULT_KV_MOUNT`     | `secret` | Name of the KV v2 mount                                                  |
| `ORCH_VAULT_TOKEN`        | unset    | Vault token, or use the two AppRole variables below                      |
| `ORCH_VAULT_ROLE_ID`      | unset    | AppRole role id                                                          |
| `ORCH_VAULT_SECRET_ID`    | unset    | AppRole secret id                                                        |
| `ORCH_AWS_SECRETS_REGION` | unset    | Region of AWS Secrets Manager. Setting it enables that provider          |
| `AWS_ACCESS_KEY_ID`       | unset    | Standard AWS credentials, when the server has no role of its own         |
| `AWS_SECRET_ACCESS_KEY`   | unset    | Same                                                                     |
| `AWS_SESSION_TOKEN`       | unset    | Same                                                                     |

The paths, the permissions each provider needs and the reference syntax are
in the [server README](../apps/server/README.md#external-environment-providers).

### Metrics, traces and backups

See [Observability](observability.md) and
[Backup and recovery](backup-recovery.md).

| Variable                       | Default         | Set in       | What it does                                                    |
| ------------------------------ | --------------- | ------------ | --------------------------------------------------------------- |
| `ORCH_METRICS_TOKEN`           | unset (off)     | secrets file | Serves Prometheus metrics to a scraper that presents this token |
| `ORCH_METRICS_PORT`            | unset           | secrets file | Separate listener for the metrics                               |
| `ORCH_METRICS_HOST`            | `127.0.0.1`     | secrets file | Address of that listener                                        |
| `ORCH_TRACING_OTLP_ENDPOINT`   | unset (off)     | secrets file | OpenTelemetry collector that receives the traces                |
| `ORCH_TRACING_OTLP_HEADERS`    | unset           | secrets file | Headers sent to the collector                                   |
| `ORCH_TRACING_SAMPLE_RATIO`    | `1`             | secrets file | Share of the traces kept, from 0 to 1                           |
| `ORCH_TRACING_SERVICE_NAME`    | `<slug>-server` | secrets file | Service name in the traces                                      |
| `ORCH_BACKUP_DIR`              | `./backups`     | `.env`       | Where the `backup` profile writes                               |
| `ORCH_BACKUP_INTERVAL_SECONDS` | `86400`         | `.env`       | Time between two backups                                        |
| `ORCH_BACKUP_RETENTION_DAYS`   | `14`            | `.env`       | Days a backup is kept                                           |

### Kubernetes

The chart sets these from its values ([Kubernetes sandboxes](#kubernetes-sandboxes)).

| Variable                                | Default             | What it does                                       |
| --------------------------------------- | ------------------- | -------------------------------------------------- |
| `ORCH_KUBERNETES_NAMESPACE`             | `default`           | Namespace of the sandbox Pods                      |
| `ORCH_KUBERNETES_KUBECONFIG`            | in-cluster          | Kubeconfig path, for a server outside the cluster  |
| `ORCH_KUBERNETES_SERVER_NAMESPACE`      | the namespace above | Namespace of the server, for the network policies  |
| `ORCH_KUBERNETES_SERVER_PORT`           | the runner port     | Server port the sandboxes may reach                |
| `ORCH_KUBERNETES_VOLUME_MIB`            | `10240`             | Size of a sandbox volume                           |
| `ORCH_KUBERNETES_VOLUME_QUOTA_ENFORCED` | `false`             | Whether the storage class enforces the volume size |
| `ORCH_KUBERNETES_STORAGE_CLASS`         | cluster default     | Storage class of the sandbox volumes               |
| `ORCH_KUBERNETES_USER_NAMESPACES`       | `false`             | Whether the Pods run in user namespaces            |
| `ORCH_KUBERNETES_POD_PIDS_LIMIT`        | unset               | The kubelet's `podPidsLimit` on the sandbox nodes  |
| `ORCH_KUBERNETES_EGRESS_CIDRS`          | empty               | Networks the sandbox Pods may reach                |

### Fake agent

The fake agent replays a script instead of calling a model. It is for tests
and demonstrations, and is absent from the example files.
`ORCH_FAKE_AGENT_ENABLED=true` in `.env` (or `server.fakeAgentEnabled=true`
with Helm) offers it for new sessions; `ORCH_FAKE_SPEED` (default `1`)
multiplies its delays. The released images leave it off. A server run
outside production (`NODE_ENV` other than `production`) offers it unless the
variable says `false`.
