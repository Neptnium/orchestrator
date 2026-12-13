# Docker sandboxes and the socket proxy

How the server creates sandboxes on Docker, and how its access to the Docker
API is limited. Code: `apps/server/src/sandbox/docker-sandbox-provider.ts`
(provider) and `apps/server/src/sandbox/socket-proxy-flags.ts` (allowlist, the
single source of the flags below). See also ARCHITECTURE.md, "Security model".

## Compose resources

Compose labels its service containers, networks, named volumes and locally
built images with `orch.managed=true` and `orch.instance=<instance id>`. The
instance defaults to `ORCH_APP_SLUG`. The default image tags are
`orchestrator-server:local`, `orch-sandbox:local` and
`orch-sandbox-agents:local`. Set `ORCH_SANDBOX_IMAGE_PREFIX` to the project slug
for a second installation on the same Docker host.

A locked e2e run sets a unique `orch-e2e-<run>` slug and image prefix and
reuses the locally available Postgres and socket-proxy images. Its cleanup
requires both ownership labels and removes built images by their run-specific
tags. Docker build cache is shared across runs.

The `multi` profile adds the services of [Several servers](#several-servers)
(`redis`, `minio`, `minio-init`, `socket-proxy-b`, `server-b`, `lb`) and the
`minio-data` volume, with the same labels.

## Sandbox resources

Each sandbox is one container and one named volume:

| Resource  | Name                        | Notes                                                         |
| --------- | --------------------------- | ------------------------------------------------------------- |
| Container | `orch-sbx-<sandboxId>`      | Runs the sandbox image (the runner) as user `agent`.          |
| Volume    | `orch-sbx-<sandboxId>-data` | Mounted at `/data`: workspace and runner state. Kept on stop. |

`sandboxId` is a UUID; the provider refuses anything else, so names and API
paths can be matched exactly by the proxy.

Both carry the labels `orch.managed=true`, `orch.instance=<instance id>`,
`orch.sandbox.id=<sandboxId>` and `orch.role=sandbox`. The instance id
identifies the installation: `list` only returns this installation's
containers, and every operation on an existing container or volume first
checks the three identity labels and refuses (error, HTTP 409) a resource of
another installation or an unmanaged one that happens to use the name.

Container settings:

- image, environment and (tests only) command from the `SandboxSpec`; the
  environment is sent in the request body only (see "Secrets" below);
- the volume mounted at `/data` (a `volume` mount, never a bind mount);
- `NetworkMode` = the configured sandbox network (`ORCH_SANDBOX_NETWORK`), or
  the restricted one (`ORCH_SANDBOX_RESTRICTED_NETWORK`) in restricted egress
  mode; it must already exist (created by compose). See "Network egress";
- `Memory` = `MemorySwap` = `memoryBytes` (no swap, so the OOM killer acts at
  the limit and the server sees `oomKilled`), `NanoCpus` = `cpus × 10⁹`,
  `PidsLimit`;
- `Init: true` (tini reaps zombies left by agents and forwards SIGTERM);
- `CapDrop: ['NET_RAW']`: even sandbox root lacks raw and packet sockets.
  Existing containers need to be recreated for this setting to take effect;
- no restart policy: the server detects exits and OOM kills and records them;
- json-file logs capped at 3 × 10 MB;
- not privileged, no published ports, no host mounts.

The live browser changes none of this. Chromium runs inside the sandbox as
the `agent` user with what the container already has: no added capability,
no seccomp or AppArmor option, no larger `/dev/shm` (the browser is started
with `--disable-dev-shm-usage`), no published port (its DevTools endpoint
listens on the container's loopback interface). That is also why it runs
with `--no-sandbox` there: see ARCHITECTURE.md, "Security model". The
browser's network is the sandbox's: the configured sandbox network, on which
it finds the server's alias and other sandboxes, and from which the socket
proxy and Postgres cannot be reached (they are on other compose networks).
The e2e checks that last point from inside a sandbox's browser, by service
name and by container address (step 9b).

The official bases must already be present on the Docker host. The server
verifies the selected image and creates the container by immutable image ID.
The `IMAGE` column in `docker ps` may show the ID. The container's
`orch.sandbox.image` label and the creation log carry the configured
reference. To show both in the container list, run

```sh
docker ps --filter label=orch.sandbox.id --format '{{.Names}} {{.Label "orch.sandbox.image"}} {{.Image}}'
```

For custom images, the server pulls an allowlisted reference or builds a
repository context. Registry auth is sent in the Docker `X-Registry-Auth`
header. Build requests contain the context without runtime credentials. See
[Project sandbox images](sandbox-images.md).

### Idempotency

Every method may be retried (pg-boss jobs):

| Method    | Behaviour                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `create`  | Volume create returns the existing volume. On container 409, reuse requires matching ownership labels and, when supplied, the same runner token. |
| `start`   | Ignores 304 (already running). A missing container is an error.                                                                                  |
| `stop`    | Ignores a missing container, 304 (already stopped) and 404.                                                                                      |
| `remove`  | Force-removes the container and ignores 404. Removes the volume only when asked and ignores 404 for the volume too.                              |
| `inspect` | Maps 404 to `missing` and Docker's `0001-01-01T00:00:00Z` ("never") to `null`.                                                                   |
| `list`    | Returns all containers with `orch.managed=true` and `orch.instance=<id>`.                                                                        |

Each HTTP request has a 15-second deadline covering connection and response
body. Provision and stop jobs can also cancel their lifecycle requests when
their claim expires. Cancelling the HTTP request closes the client connection.
Docker may still finish a mutation it has already accepted.

### Secrets

The environment holds the runner token, the agent credential sealing key
and the public runner CA certificate.
dockerode serializes every create option into the query string unless told
otherwise, and query strings end up in proxy and daemon logs; the provider
passes an explicit query (`name` only) and body. Errors and logs never contain
environment values: messages name the operation and sandbox id, Docker's
reason is redacted of every env value, and the original dockerode error is not
attached as `cause`.

For WebSocket upgrades and runner HTTP requests, the server verifies the
bearer token and checks the direct TCP peer against the assigned addresses of
the running container on `ORCH_SANDBOX_NETWORK`. It uses the existing container
inspect endpoint, checks the ownership labels and verifies the provisioned
token. The runner must reach the server without a proxy or NAT that rewrites
its source address. This check limits off-sandbox use of a stolen token.
Processes inside the sandbox can still read and use its token or relay
requests through it. Runner WebSocket and HTTP traffic use the internal
TLS listener on port 3443 by default. See [Runner channel TLS](runner-tls.md)
for CA configuration and legacy sandbox upgrades.

## Network egress

How sandboxes reach the internet (owner's SEC-01 decision: restricted
egress before several users and autonomous modes). Code:
`apps/egress-proxy` (the proxy), `apps/server/src/egress/` (the decisions),
`packages/protocol/src/egress.ts` (rules and wire formats).

### Modes

| Mode                 | How                                              | Network of new sandboxes                     | Their way out                               |
| -------------------- | ------------------------------------------------ | -------------------------------------------- | ------------------------------------------- |
| `open` (the default) | `deploy/compose/docker-compose.yml` alone        | `ORCH_SANDBOX_NETWORK`, a normal bridge      | direct, as before restricted egress existed |
| `restricted`         | plus the overlay `deploy/compose/restricted.yml` | `ORCH_SANDBOX_RESTRICTED_NETWORK`, see below | the egress proxy only, to allowed hosts     |

```
docker compose -f deploy/compose/docker-compose.yml \
  -f deploy/compose/restricted.yml up --build
```

The overlay adds the egress proxy, the restricted and `egress` networks,
the credential volume, and sets `ORCH_EGRESS_MODE=restricted` on the
server. Without it nothing of restricted egress is created, so the default
stack runs on any engine. A sandbox keeps the network it was created on
until it is provisioned again (a new session, or a restart of the session's
sandbox); its runner is still recognized on either network. Stop the
running sessions after switching to `restricted` if none may keep direct
egress, and before switching back (`up` without the overlay, plus
`--remove-orphans` for the proxy): the server then leaves the restricted
network, and restricted sandboxes can no longer reach it.

Networks in `restricted` mode:

```
 restricted sandbox ──┐  sandboxes-restricted (internal: no route out)
                      ├──▶ server:3000 (runner WebSocket and routes, unchanged)
                      └──▶ egress-proxy:3128 ──▶ egress (bridge) ──▶ internet
                                │
                                └── POST /api/egress/decisions ──▶ server
```

The egress proxy is the only container on the restricted network and on a
network with a route out (`egress`, where nothing else is attached). The
server is on the restricted network too (alias `server`), as on the open
one, so runners dial it directly as before: the server still checks their
direct address. It forwards nothing.

The restricted network is `internal` (no default route) and its bridge's
gateway mode is `isolated` for IPv4 and IPv6
(`com.docker.network.bridge.gateway_mode_ipv4/6`): the bridge gets no
address of the Docker host. Without it, a Linux engine gives an internal
bridge a host address (the subnet's `.1`), and any host service listening
on that address or on `0.0.0.0` answers a sandbox directly, outside the
proxy and its address policy (reproduced on Docker Engine 29.1.3; the e2e
checks that a listener in the host's network namespace is out of reach).

**Fail closed.** The isolated mode needs Docker Engine 28 or later (tested
on 29.1.3). An engine that knows gateway modes but not this one refuses to
create the network, so the overlay does not start; an older one ignores
the option and creates an ordinary internal bridge (both per the review of
this feature, from the engine's sources; not run here). So before each
restricted sandbox the provider inspects the network (`GET
/networks/{name}`, allowed read-only by the socket proxy) and refuses to
create the sandbox unless the network exists, carries this installation's
labels, is internal and has no gateway address in its IPAM configuration;
the session then fails with the reason (`provision_failed`). The server
also checks once at start and logs `restricted egress cannot be enforced`.
`docker network inspect <network>` shows the same: `isolated` in `Options`
and an empty `Gateway`.

### The proxy

A small Node proxy written for this purpose (`apps/egress-proxy`, image
`images/egress-proxy`, pinned `node:24.24.0-bookworm-slim` like the other
images, no dependency but zod). It holds no policy. For each
new destination it asks the server with the client's address and the
destination, then resolves the name itself and connects:

- `CONNECT host:port` (HTTPS, and any TLS client): decided on the host name
  the client names; once allowed, bytes are relayed both ways. No TLS
  interception: the proxy never sees the content.
- absolute-form plain HTTP (`GET http://host/path`): decided on the URL's
  host, which replaces the `Host` header sent on, so a request cannot name
  one host and address another.
- `GET /healthz` (origin-form) answers `200` for the health check; other
  origin-form requests `400`, upgrades `501`.

Refusals carry a `Proxy-Status` header (RFC 9209) and a one-line text body:
`403` `http_request_denied` (not on the allowlist), `403`
`destination_ip_prohibited` (see below), `502` (DNS or connection failure),
`503` `proxy_internal_error` (the server did not answer: the proxy fails
closed). `curl` prints `CONNECT tunnel failed, response 403`; git, npm and
pip print a similar error.

**Non-public destinations.** Whatever the server allowed, the proxy connects
only to public addresses: a name that resolves (or rebinds) to a loopback,
private, link-local (cloud metadata `169.254.169.254`), CGNAT or other
special address is refused, with the ranges of
`NON_PUBLIC_IPV4_RANGES`/`NON_PUBLIC_IPV6_RANGES` (the same the server uses
for its own outbound requests). The operator can allow networks of their
own, such as a registry on the LAN: `ORCH_EGRESS_PRIVATE_NETWORKS`
(CIDR list, on the proxy).

**No answer outlives its connection.** Docker hands a released address to
the next container, so an answer about an address holds only for the
moment it was given: the server looks the sandbox up for each question
(one filtered `GET /containers/json` and its row) and answers with
`ttlSeconds` 0, and the proxy asks once for each new connection, sharing
no answer between connections, not even one still on its way. Each answer
names the sandbox it was for (`<id>:<generation>`). An open tunnel is
asked about again every 60 s and closed when the answer refuses it (an
allowlist change) or names another sandbox. A question that fails keeps
the tunnel for at most 90 s from the last answer that allowed it, so a
restarting server does not cut transfers in progress; past that the tunnel
is closed. A plain HTTP request is decided
on its own, even on a kept-alive connection.

Why not a well-known proxy (Squid, tinyproxy): the allowlist is per project
and lives in Postgres, and a refusal must reach the session. A stock proxy
would need its configuration regenerated and reloaded on each change, and
its logs parsed to surface refusals; this one asks the server, which knows
the sandbox, its sessions and their projects.

Compose runs it read-only, with every capability dropped,
`no-new-privileges`, 256 MB and 256 processes, as the image's `node` user.

### Who is asking

The proxy identifies its client by the TCP source address on the restricted
network: the server finds the running sandbox at that address
(`SandboxProvider.sandboxAt`, one `GET /containers/json` filtered on this
installation's labels). As for runner authentication, this relies on the
Docker network: a sandbox cannot change its address or forge packets
(`NET_RAW` dropped, no `NET_ADMIN`). No credential is put in the proxy URL,
so every client works, Chromium included.

The decision route (`POST /api/egress/decisions`) answers only the proxy,
and refuses anyone else with `403`. Two checks:

- **A credential.** At startup the servers initialize one shared random token
  (`egress_…`, registered for redaction) to `ORCH_EGRESS_TOKEN_FILE`, on
  the `egress-credential` volume, owner and group read only; the proxy
  mounts the volume read-only and sends the token with each question
  (`Authorization: Bearer`). Every replica and the proxy read the same
  file. Sandboxes never see the volume.
  This is what binds the route to the proxy: Docker can give a recreated
  proxy's old address to a sandbox.
- **The address.** The direct socket peer must also be one of the
  addresses of the host of `ORCH_EGRESS_PROXY_URL` (the compose service
  name, resolved by Docker's DNS, which a sandbox cannot change).

`restricted` mode refuses to start without `ORCH_EGRESS_TOKEN_FILE`
(compose sets it). With the `multi` profile, both servers mount the same
credential volume and join the restricted network. To rotate the credential,
remove the file and start a server to create its replacement. Decision
requests fail closed while the file is absent.

### The allowlist

A rule is `host`, `*.domain` (every name under it, not the domain itself)
or an IP address, each allowing ports 80 and 443, or the one port of
`host:port`. Names are compared after IDNA and lowercase normalization; a
bare `*` and `*.tld` are refused. A destination is allowed when one rule of
these matches:

1. the installation's list, `ORCH_EGRESS_ALLOWLIST`: comma- or
   space-separated; unset, empty or the word `default` stands for the
   built-in list (`DEFAULT_EGRESS_ALLOWLIST`: the npm, PyPI, crates.io, Go,
   RubyGems and Maven registries, nodejs.org, Debian's archive, github.com
   and its download hosts, gitlab.com, and the Anthropic and OpenAI APIs
   Claude Code and Codex use), so `default,pkgs.example.com` adds a host;
2. the configured git hosts: the GitHub App's repository and API hosts and
   the base URL of every source control connection;
3. the host of each session's repository (the project's own repository);
4. each session's project additions, `ProjectSettings.egress.allowedHosts`
   (`PATCH /api/projects/:id`, up to 100 rules; no settings tab yet).

### In the sandbox

A restricted sandbox gets `HTTP_PROXY`, `HTTPS_PROXY`, their lowercase
spellings (curl reads `http_proxy` only), `NO_PROXY`/`no_proxy`
(`localhost,127.0.0.1,::1` and the server's host from
`ORCH_RUNNER_SERVER_URL`, so the runner never goes through the proxy) and
`NODE_USE_ENV_PROXY=1` (Node's own `fetch` and `http` then honour them).
git, npm, pnpm, pip, curl, Claude Code, Codex and Chromium read these
variables. The sandbox image keeps them across `sudo` (`env_keep`), so
`sudo apt-get install` works. A tool that ignores proxy variables, or a
protocol other than HTTP(S) (git over SSH, raw TCP), has no way out.
DNS of outside names does not resolve inside the sandbox: the proxy
resolves them.

### Refusals in the session

Each refusal is logged by the server (`egress denied`, with the sandbox,
its sessions, host and port; the time is the line's) and sent to the
sandbox's sessions as the `session.network_denied` command, which the
runner writes as a `network.denied` event: the timeline shows "Network
access blocked" with the host. Both at most once a minute per sandbox,
host and port. The proxy logs its refusals too (client address, host,
port, once a minute). A runner older than this feature does not get the
command; the server's log line remains. A refusal for a non-public address
is only in the proxy's log.

### What it does not cover

- An allowed host is a way out for anything sent to it: github.com accepts
  pushes and gists to any account whose token the agent has, a model API
  any request. Restricted egress narrows where data can go; it does not
  stop exfiltration through an allowed service.
- No TLS interception: a client can name an allowed host in `CONNECT` and
  another one in TLS SNI or HTTP `Host` behind a shared front (domain
  fronting on a CDN). The proxy cannot see it.
- Sandboxes on the restricted network still reach each other and the
  server, as on the open network (ARCHITECTURE.md, "Known risks").
- A tunnel opened just before an allowlist change keeps its access until
  its next re-check (60 s at most).
- Docker only: the Kubernetes provider refuses a restricted sandbox (its
  sessions fail with `restricted egress requires Docker`) until it gets an
  egress proxy and a network policy of its own.

## Endpoints the provider calls

All addressed by name, unversioned paths (dockerode's default):

| Method   | Path                                  | Used by                                                        |
| -------- | ------------------------------------- | -------------------------------------------------------------- |
| `POST`   | `/volumes/create`                     | `create`                                                       |
| `GET`    | `/volumes/orch-sbx-<id>-data`         | `create`, `remove` (ownership check)                           |
| `DELETE` | `/volumes/orch-sbx-<id>-data`         | `remove` with `removeVolume`                                   |
| `GET`    | `/volumes/orch-home-<account id>`     | `create` with `agentHome`, `removeAgentHome` (ownership check) |
| `DELETE` | `/volumes/orch-home-<account id>`     | `removeAgentHome`                                              |
| `GET`    | `/networks/<restricted network>`      | `checkRestrictedEgress`, restricted create                     |
| `POST`   | `/containers/create?name=…`           | `create`                                                       |
| `GET`    | `/containers/orch-sbx-<id>/json`      | state, ownership and runner authentication                     |
| `POST`   | `/containers/orch-sbx-<id>/start`     | `start`                                                        |
| `POST`   | `/containers/orch-sbx-<id>/stop`      | `stop`                                                         |
| `DELETE` | `/containers/orch-sbx-<id>`           | `remove`                                                       |
| `GET`    | `/containers/json?all=true&filters=…` | `list`, `sandboxAt` (restricted egress)                        |
| `GET`    | `/_ping`                              | `ping()` (health check)                                        |

## Socket proxy

The server never mounts the Docker socket. It talks HTTP to
[`wollomatic/socket-proxy`](https://github.com/wollomatic/socket-proxy),
pinned to **1.14.0**, the only container with the socket.

How 1.14.0 matches requests (from its README, confirmed by the integration
test):

- one `-allow<METHOD>=<regex>` flag per rule; the flag may be repeated (since
  1.12); a method without any rule is refused with **405**, a path that
  matches no rule of its method with **403**;
- `^` and `$` are added automatically, so alternatives must be grouped:
  `(start|stop)`, never `start|stop`;
- the regex is matched against the URL path as sent, **without the query
  string**, and **with** the API version prefix (`/v1.47/…`) when the client
  sends one;
- `-allowbindmountfrom` inspects create bodies for bind mounts (the only body
  inspection the proxy does).

### Flags

Ready to paste into the compose file. `-allowfrom` names the server's compose
service (the proxy resolves it, one host name per proxy); it is in the
entrypoint, so that the second server's proxy of the `multi` profile reuses
the same list of flags (`command: *socket-proxy-allowlist`) with
`-allowfrom=server-b`:

```yaml
socket-proxy:
  image: wollomatic/socket-proxy:1.14.0
  labels: *orch-labels # defined in docker-compose.yml
  restart: unless-stopped
  user: '65534:${ORCH_DOCKER_GID:-0}' # nobody + the group owning docker.sock on the host
  read_only: true
  cap_drop: [ALL]
  security_opt: [no-new-privileges]
  mem_limit: 64M
  volumes:
    - /var/run/docker.sock:/var/run/docker.sock:ro
  networks: [docker-api] # internal network shared with the server only, no published ports
  healthcheck:
    test: ['CMD', './healthcheck']
    interval: 10s
    timeout: 5s
    retries: 2
  entrypoint: ['/socket-proxy', '-allowfrom=server']
  command: &socket-proxy-allowlist
    - '-loglevel=INFO'
    - '-listenip=0.0.0.0'
    - '-proxyport=2375'
    - '-shutdowngracetime=5'
    - '-watchdoginterval=300'
    - '-stoponwatchdog'
    - '-allowhealthcheck'
    - '-allowbindmountfrom=/nonexistent/orch-bind-mounts-denied'
    - '-allowGET=(/v1\.[0-9]+)?/(_ping|version)'
    - '-allowHEAD=(/v1\.[0-9]+)?/_ping'
    - '-allowHEAD=(/v1\.[0-9]+)?/containers/orch-sbx-[0-9a-fA-F-]{36}/archive'
    - '-allowGET=(/v1\.[0-9]+)?/images/[a-zA-Z0-9][a-zA-Z0-9_.:@-]*(/[a-zA-Z0-9][a-zA-Z0-9_.:@-]*)*/json'
    - '-allowPOST=(/v1\.[0-9]+)?/(images/create|build)'
    - '-allowGET=(/v1\.[0-9]+)?/containers/json'
    - '-allowGET=(/v1\.[0-9]+)?/containers/orch-sbx-[0-9a-fA-F-]{36}/json'
    - '-allowPOST=(/v1\.[0-9]+)?/containers/create'
    - '-allowPOST=(/v1\.[0-9]+)?/containers/orch-sbx-[0-9a-fA-F-]{36}/(start|stop)'
    - '-allowDELETE=(/v1\.[0-9]+)?/containers/orch-sbx-[0-9a-fA-F-]{36}'
    - '-allowGET=(/v1\.[0-9]+)?/volumes/orch-sbx-[0-9a-fA-F-]{36}-data'
    - '-allowPOST=(/v1\.[0-9]+)?/volumes/create'
    - '-allowDELETE=(/v1\.[0-9]+)?/volumes/orch-sbx-[0-9a-fA-F-]{36}-data'
    - '-allowGET=(/v1\.[0-9]+)?/volumes/orch-home-[0-9a-fA-F-]{36}'
    - '-allowDELETE=(/v1\.[0-9]+)?/volumes/orch-home-[0-9a-fA-F-]{36}'
    - '-allowGET=(/v1\.[0-9]+)?/networks/[0-9A-Za-z][0-9A-Za-z_.-]*'
```

The server then uses `dockerHost: tcp://socket-proxy:2375`.

`ORCH_DOCKER_GID` is the group that owns the socket on the host (`stat -c %g
/var/run/docker.sock` on Linux; `0` on Docker Desktop, whose socket is
`root:root` inside its VM). The proxy runs as `nobody` in that group.

### Why each flag

| Flag                                                              | Why                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-allowfrom=server`                                               | Only the server container may connect (the integration test uses `0.0.0.0/0` because the port is published on `127.0.0.1` only). With the `multi` profile, `socket-proxy-b` accepts `server-b` only.                                                                                                                                           |
| `-listenip=0.0.0.0`, `-proxyport=2375`                            | The proxy is reached over a Docker network, not loopback. Not published on the host.                                                                                                                                                                                                                                                           |
| `-loglevel=INFO`                                                  | Logs blocked requests (WARN) without logging every allowed URL (DEBUG).                                                                                                                                                                                                                                                                        |
| `-shutdowngracetime=5`                                            | Fast restarts; the server retries failed calls.                                                                                                                                                                                                                                                                                                |
| `-watchdoginterval=300`, `-stoponwatchdog`                        | If the Docker socket disappears (daemon restart), the proxy exits and compose restarts it instead of answering errors forever.                                                                                                                                                                                                                 |
| `-allowhealthcheck`                                               | Enables the bundled `./healthcheck` binary used by the compose healthcheck.                                                                                                                                                                                                                                                                    |
| `-allowbindmountfrom=/nonexistent/orch-bind-mounts-denied`        | The provider never uses bind mounts. Restricting bind sources to a directory that does not exist makes the proxy refuse (403) any container or volume create that asks for a host bind mount (`Binds`, `Mounts` of type `bind`, `VolumesFrom`, local volumes with `o=bind`). Verified by the integration test.                                 |
| `-allowGET=(/v1\.[0-9]+)?/(_ping\|version)`                       | Health check and version negotiation; read-only, no data.                                                                                                                                                                                                                                                                                      |
| `-allowHEAD=(/v1\.[0-9]+)?/_ping`                                 | Same, for clients that ping with `HEAD`.                                                                                                                                                                                                                                                                                                       |
| `-allowHEAD=…/containers/orch-sbx-[0-9a-fA-F-]{36}/archive`       | Read metadata to check the runner file before startup. The proxy cannot constrain the path query.                                                                                                                                                                                                                                              |
| `-allowGET=…/images/…/json`                                       | Inspect an image's layer chain, configuration, and immutable ID.                                                                                                                                                                                                                                                                               |
| `-allowPOST=…/(images/create\|build)`                             | Pull an allowlisted image or build a validated repository Dockerfile. The application enforces the registry allowlist and build policy.                                                                                                                                                                                                        |
| `-allowGET=…/containers/json`                                     | `list`. Returns every container of the host (names, labels, images): accepted, the proxy cannot filter responses.                                                                                                                                                                                                                              |
| `-allowGET=…/containers/orch-sbx-[0-9a-fA-F-]{36}/json`           | Inspect, sandbox containers only.                                                                                                                                                                                                                                                                                                              |
| `-allowPOST=…/containers/create`                                  | `create`. The name is a query parameter, which the proxy does not see: creation cannot be restricted to `orch-sbx-*` names.                                                                                                                                                                                                                    |
| `-allowPOST=…/containers/orch-sbx-[0-9a-fA-F-]{36}/(start\|stop)` | `start` and `stop`, sandbox containers only.                                                                                                                                                                                                                                                                                                   |
| `-allowDELETE=…/containers/orch-sbx-[0-9a-fA-F-]{36}`             | `remove` (`?force=true` is a query parameter).                                                                                                                                                                                                                                                                                                 |
| `-allowGET=…/volumes/orch-sbx-[0-9a-fA-F-]{36}-data`              | Ownership check before deleting a volume and after creating it.                                                                                                                                                                                                                                                                                |
| `-allowPOST=…/volumes/create`                                     | `create`. As for containers, the name is in the body and cannot be restricted.                                                                                                                                                                                                                                                                 |
| `-allowDELETE=…/volumes/orch-sbx-[0-9a-fA-F-]{36}-data`           | `remove` with `removeVolume`, sandbox volumes only.                                                                                                                                                                                                                                                                                            |
| `-allowGET=…/volumes/orch-home-[0-9a-fA-F-]{36}`                  | Ownership check of an agent account's credential volume (docs/protocol.md, "Agent accounts"), after creating it and before deleting it.                                                                                                                                                                                                        |
| `-allowDELETE=…/volumes/orch-home-[0-9a-fA-F-]{36}`               | `removeAgentHome`, when an account signed in with its CLI is removed. Docker refuses while a container still mounts the volume; the server tries again later.                                                                                                                                                                                  |
| `-allowGET=…/networks/[0-9A-Za-z][0-9A-Za-z_.-]*`                 | Read-only inspect of one named network, for the restricted network check (restricted egress). No `/` in the name, so no sub-resource (`connect`, `disconnect`); listing, creating and removing networks stay denied. It shows a network's options, subnets and attached containers, which `GET /containers/json` already shows for containers. |

Every rule accepts an optional `/v1.NN` prefix so the allowlist keeps working
if the provider pins an API version. The sandbox-name character class
`[0-9a-fA-F-]` has neither `/` nor `.`, so a name can never be followed by a
sub-resource and never contains `..`.

**Denied**, among others (all asserted by the integration test, 403 or 405):
container exec (`POST /containers/{id}/exec`, `/exec/{id}/start`,
`/exec/{id}/resize`, `/exec/{id}/json`), attach (`/containers/{id}/attach`,
`/attach/ws`), logs, archive (file copy in and out), kill, update, anything on
a non-sandbox container or volume, image export and deletion, network list,
creation, removal and connection, events,
`/info`, prune endpoints, swarm secrets and sessions.

Health checks of the server against Docker go through `GET /_ping`
(`DockerSandboxProvider.ping()`). Container events are not allowed: the server
polls `inspect`/`list` to detect exits and OOM kills.

### Remaining risk (not solved tonight)

The proxy matches method and path only; apart from bind mounts it does not
inspect create bodies. Whoever controls the server (or can reach the proxy
from an allowed address) can still `POST /containers/create` with
`Privileged: true`, `NetworkMode: host`, `PidMode: host`, added capabilities
or devices, then start it **if** it is named `orch-sbx-<uuid>`, and so gain
root on the host. The integration test asserts that a privileged create still
passes, so this note is revisited if the proxy changes. `GET
/containers/json` also discloses the names, images and labels of every
container on the host. Mitigations planned (ARCHITECTURE.md): a proxy that
validates create bodies against a fixed template, rootless Docker or user
namespaces, or a Kubernetes provider with admission policies.

## Several servers

The `multi` profile runs two servers on one host, for testing what
ARCHITECTURE.md, "Several servers", describes. Not a production setup: one
host, one MinIO drive, no TLS. To start it, uncomment the "Several servers"
block of `.env.example` in your `.env` (it sets `COMPOSE_PROFILES=multi`,
`ORCH_EVENT_BUS=redis`, `ORCH_BLOB_STORE=s3` and the MinIO settings), then:

```bash
docker compose -f deploy/compose/docker-compose.yml up --build
```

| Service          | Role                                                                                                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `redis`          | The EventBus channel (`redis:8.2.3-alpine3.22`, pinned by digest). No persistence: signals only.                                                                                                        |
| `minio`          | The S3 blob store. Upstream MinIO no longer publishes images; this is Pigsty's community build (`pgsty/minio:RELEASE.2026-08-04T00-00-00Z`, pinned by digest). Root user and password: the S3 key pair. |
| `minio-init`     | Creates `ORCH_S3_BUCKET` with `mc`, then exits. MinIO aborts incomplete multipart uploads after a day by itself.                                                                                        |
| `server`         | Server A: the default server, reached by the other at `http://server-a:3000` (`ORCH_INTERNAL_URL`).                                                                                                     |
| `server-b`       | Server B: the same image and settings, its own socket proxy and `ORCH_INTERNAL_URL`, no published port.                                                                                                 |
| `socket-proxy-b` | Server B's door to the Docker API: the same allowlist, `-allowfrom=server-b`.                                                                                                                           |
| `lb`             | HAProxy (`haproxy:3.2.9-alpine`, pinned by digest), round robin over both servers with health checks; WebSockets and session streams stay open an hour.                                                 |

Open the app through the load balancer, `http://localhost:8081`
(`ORCH_MULTI_HTTP_PORT`); `ORCH_HTTP_PORT` still reaches server A alone.

**Runners do not go through the load balancer.** A server checks the TCP
address of a runner against its sandbox's container, so a runner must reach a
server directly. Both servers carry the `server` alias on the sandbox network,
and Docker's DNS spreads runners over them: a session's runner is connected to
either, and the other forwards what needs it (previews, the live browser).

Only the servers reach Redis and MinIO (the `backend` network); sandboxes
cannot. Login attempts are counted per load balancer address unless it sets
`X-Real-IP` and `ORCH_TRUSTED_PROXIES` names it (not configured here).

## Tests

- Unit (`pnpm test`): `docker-sandbox-provider.test.ts` runs the provider
  against a fake Docker API (request shapes, env kept out of URLs, error
  redaction, idempotency branches, ownership checks);
  `socket-proxy-flags.test.ts` checks the allowlist regexes against the
  endpoints above and that this page lists every flag verbatim. Restricted
  egress: the proxy (`apps/egress-proxy/src/*.test.ts`: allow, deny,
  non-public addresses, fail closed, headers), the rules
  (`packages/protocol/src/egress.test.ts`) and the server's decisions
  (`apps/server/test/egress.int.test.ts`, with Postgres).
- Integration (`pnpm --filter @app/server test:integration`, Docker
  required, skipped when `ORCH_SKIP_DOCKER_TESTS=1`):
  `docker-sandbox-provider.int.test.ts` uses `node:24.24.0-bookworm-slim` with
  command overrides; lifecycle, idempotency, exit code 3, OOM kill (64 MB),
  limits, ownership refusal, and the same lifecycle through a real
  `wollomatic/socket-proxy:1.14.0` started with the flags above (socket
  mounted read-only, port published on `127.0.0.1` only), plus the denied
  endpoints and the bind-mount refusal. Every resource is labeled
  (`orch.managed=test`, or the provider's labels with a per-run instance id)
  and removed in `afterEach`/`afterAll`. Overrides: `ORCH_TEST_DOCKER_HOST`,
  `ORCH_TEST_DOCKER_SOCKET_SOURCE`, `ORCH_TEST_DOCKER_SOCKET_GID`.
