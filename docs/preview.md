# Private dev-server preview

Start a development server in a session's sandbox on `127.0.0.1` or
`0.0.0.0` (for example on port 5173). Open the session's **Preview** tab and
select the port. The panel loads the preview in a frame. **Reload preview**
gets fresh access and opens the app at its root. **Open preview in a new
tab** creates separate access for a top-level browser tab.

The runner polls Linux TCP listener tables every two seconds and reports an
initial snapshot and subsequent changes. It excludes its own listeners and
its managed Chromium DevTools endpoints. It can forward only over IPv4
loopback. An IPv6 dual-stack listener can work if it accepts IPv4; an
IPv6-only or interface-specific listener cannot be reached over this tunnel.
A snapshot belongs to a runner connection and disappears from the list when
that connection goes away. The runner checks the actual listener again before
it connects. While Chromium is starting and its DevTools port is unknown,
the runner keeps the last snapshot and temporarily declines new tunnel connections.

## Local use

Compose publishes the preview listener on `127.0.0.1:3101` by default. Open
the app at `http://localhost:8080` or `http://127.0.0.1:8080`. Each
preview gets a hostname of the form `p5173-<session-id>.localhost` on port 3101. Modern browsers resolve these reserved names to loopback. Keep the
listener reachable on the browser's own computer. For example, forward both
the app port and the preview port for a local Kubernetes development cluster.

| Setting                    | Default                                              | Purpose                                                               |
| -------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------- |
| `ORCH_PREVIEW_PORT`        | `3101`                                               | Dedicated listener port. Compose publishes the same port on the host. |
| `ORCH_PREVIEW_BIND_HOST`   | `127.0.0.1`                                          | Address on which Compose publishes the listener.                      |
| `ORCH_PREVIEW_HOST`        | empty                                                | DNS suffix for remote previews, without `*.`.                         |
| `ORCH_PREVIEW_PUBLIC_PORT` | `443` with wildcard DNS, otherwise the listener port | Browser-facing port when different from the default.                  |

## Remote access with wildcard DNS and TLS

Use HTTPS for the app and a separate registrable domain for previews. For
example, use `https://app.example.com` for the app and
`*.preview.example.net` for previews.

1. Point the wildcard A, AAAA or CNAME record at the preview reverse proxy
   or ingress. Provision a TLS certificate that covers that wildcard.
2. Set `ORCH_PUBLIC_ORIGIN=https://app.example.com` and
   `ORCH_PREVIEW_HOST=preview.example.net`. Route the wildcard HTTPS virtual
   host to the **preview** listener. Route the app hostname to the main app
   listener. Preserve the incoming `Host`, allow HTTP/1.1 WebSocket
   upgrades, and disable proxy response buffering for streaming previews.
3. Disable access logging of the query string on the grant exchange route
   `/.well-known/orch-preview-grant`. Keep the plaintext preview listener
   behind the TLS proxy. Browsers backing the embedded panel need support for
   partitioned cookies. Use **Open preview in a new tab** if the browser blocks
   embedded access.

On Compose, a host reverse proxy can reach the default loopback binding. With
Helm, set `preview.host`, `preview.ingress.enabled`, the ingress class if
needed, and `preview.ingress.tlsSecret` to the existing namespace secret
holding the wildcard certificate. The chart publishes the listener as the
`preview` port of the server Service. An external ingress can use that port
with the same host and TLS rules.

For replicas, every instance uses the same public preview configuration and
database. The existing runner registry records each instance's preview
listener address using the hostname of its direct `ORCH_INTERNAL_URL` (or
the same direct hostname selected for ordinary internal routing). That host
must be reachable by other server instances on the instance's preview port.
A replica authorizes requests before forwarding them once to the owner of the
runner connection. The owner checks access again. This works for Docker and
Kubernetes because the only sandbox connection is the runner's existing
outbound WebSocket.

## Threat model

- **Credential theft.** Project previews require the organization member role
  or higher because they expose raw sandbox content and can change sandbox
  state. Private projects also require visibility under the project's access
  settings. Personal session previews require ownership. An authorized user can
  mint a signed navigation grant that expires in 60 seconds and is consumed
  atomically in Postgres. Treat the URL as a bearer credential until it is redeemed.
  Redemption redirects to a clean path and sets a 20-minute host-only,
  `HttpOnly`, `Secure`, partitioned cookie. The cookie is bound to the
  issuing login, session, sandbox generation, port and origin. The
  preview origin uses a different cookie site from the app. The tunnel strips
  cookies in both directions and refuses service-worker registration
  requests, so sandbox code cannot capture a subsequent grant with a
  service worker. Grants and cookies stay out of service logs and audit
  metadata. Theft of an unexpired credential would grant access to that
  specific preview while the login and session access remain valid.
- **Request forgery toward the app.** The app's same-origin checks still
  apply to writes and WebSocket admission. Preview frames cannot navigate
  the parent window. Browser origin isolation, distinct cookie sites and
  app framing restrictions protect the app from scripts and cookies set
  by sandbox content. Preview requests with a foreign `Origin` are refused.
  Cross-site subresource requests and WebSockets are refused; read-only
  top-level and iframe navigations can reach a preview with a valid cookie.
- **Other sandboxes and ports.** The hostname and grant must name the same
  session and port, and authorization checks use the current session,
  organization, sandbox generation and active runner connection. A port
  must appear in that connection's current snapshot. Every new request
  rechecks the login and access; long-lived streams also recheck them
  periodically. Logout, loss of project or organization access, a runner
  replacement and a closed listener interrupt active previews.
- **Open proxy.** The runner dials only `127.0.0.1` at the reported port.
  Absolute-form targets, CONNECT, TRACE and non-WebSocket upgrades are
  refused. Target authorization uses the real Host header. Upstream headers
  cannot forward credentials, change the destination, set browser cookies
  or instruct a reverse proxy to fetch an internal resource. A regular HTTP
  upload or download is limited to 32 MiB. A session can have 16 concurrent
  preview streams. Up to 128 additional requests wait in arrival order for up
  to 60 seconds, and the server rechecks their access when a slot opens.
  An idle stream closes after 60 seconds. Each direction allows one
  outstanding 16 KiB chunk. Tunnel data never enters the event
  log or the EventBus.

Preview responses are raw sandbox content. Public share links, sandbox
application cookies and service workers are outside the preview contract.
