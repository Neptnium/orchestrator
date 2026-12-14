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

`ORCH_MAX_USER_STREAMS` (default 100) caps concurrent session, project board,
and notification event streams, live browser viewers, and preview WebSockets
per user across server instances. Ordinary HTTP preview requests use the
preview relay's own bounded queue. `ORCH_MAX_TOKEN_STREAMS` (default 32)
additionally caps streams opened by a single personal API token. New streams
receive HTTP 429 at either limit. Both values are positive integers. The user
default leaves room for session, board, notification and viewer connections
across many tabs. A single token can follow dozens of concurrent sessions.

## Sandbox capacity

`ORCH_MAX_SANDBOXES` caps active session sandboxes across the installation
(default 5). Instance and organization policies expose `sandboxConcurrency`
with optional `perUser` and `perProject` caps. For each field, the lower cap
applies if both policies set it. Organization settings inherit unset fields
from the instance policy. A cap left unset at both levels adds no restriction.
For multi-user installations, a recommended per-user
cap is about 80% of the global cap (4 with the stock cap of 5). A per-project
cap of 8 is a starting point for installations with a higher global cap.
Usage settings can also set stricter sandbox quotas for the organization,
a project, or a member. The per-user policy cap includes the user's
project-less sandboxes. Sleeping sandboxes are exempt until they wake. A
wake refused at capacity can be retried after a slot frees up.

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
install. To change the profile afterwards, set `ORCH_SANDBOX_PROFILE` in
`deploy/compose/.env` and run the installer again. See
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

Set `sandbox.profile=hardened` and `sandbox.podPidsLimit` to the kubelet's
configured limit (at most 512 with the default server settings) to enable
hardened sandboxes. Set `sandbox.userNamespaces=true` on clusters whose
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

Use `sandbox.cpus`, `sandbox.memoryMiB` and `sandbox.maxActive` to size the
workload. If you supply `sandbox.instanceId`, keep it stable and unique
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
