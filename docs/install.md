# Install

## Docker Compose

Install Docker Engine or Docker Desktop with Buildx and Compose 2.24 or newer,
and have OpenSSL available on the host. Clone the repository and run:

```sh
bash scripts/install.sh
```

On a fresh checkout the installer writes a random PostgreSQL password to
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

The installer builds the images, waits for the server to become ready and
prints the app URL (normally `http://localhost:8080`). You can set
`ORCH_HTTP_PORT` and `ORCH_PUBLIC_ORIGIN` in `deploy/compose/.env` and rerun
the installer. The default published port listens on the Docker host's
interfaces. Set `ORCH_COOKIE_SECURE=true` when you configure an HTTPS reverse
proxy and see the [server's request policy](../apps/server/README.md#http-request-policy).

If `deploy/compose/.env` already exists, the installer uses the existing
configuration. To enable encryption on an older install or restore a key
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
provisioner for the server's blobs. The server image built from
`images/server/Dockerfile` includes the web UI and serves it alongside the
API. Build the image from the checkout you want to deploy, then publish it
to a registry your cluster can pull from. Use a unique tag or digest.
For example, set the repository and tag for your registry:

```sh
server_image=registry.example.com/orch/server:0.1.0
docker build -f images/server/Dockerfile -t "$server_image" .
docker push "$server_image"
```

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
helm upgrade --install trial deploy/helm --namespace orch-system \
  --set-string server.image="$server_image" \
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

Enable the provider only with a server image built from a revision that
includes the [Kubernetes SandboxProvider](https://github.com/Neptnium/orchestrator/pull/107).
With `sandbox.enabled` disabled, you can deploy the API and web UI with an
older image, but session provisioning is unavailable in this chart. The
chart does not deploy a Docker socket or socket proxy.

Build and publish the sandbox image from the same revision using
`docker build --target runtime -f images/sandbox/Dockerfile`, and set the
image reference in a values file:

```yaml
sandbox:
  enabled: true
  image: registry.example.com/orch/sandbox:0.1.0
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
among releases sharing the sandbox namespace. Use `sandbox.agentsImage`
for the optional image built with the `agents` target. Configure pull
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
