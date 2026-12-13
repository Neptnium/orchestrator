# Runner channel TLS

New sandboxes use `wss://` for the runner WebSocket and `https://` for the
runner HTTP API, including agent sign-in, project environment, git credentials,
attachments and artifacts. Agents that use the model gateway reach it over the
same HTTPS listener. The runner receives the public CA certificate as
`ORCH_RUNNER_CA_CERT` at provisioning and verifies the server's certificate
and hostname. The bearer token, sandbox generation, route scopes and direct
sandbox IP checks still apply.

The internal listener defaults to port 3443. Compose sandboxes reach
`wss://server:3443` over the sandbox network. Helm exposes the runner port
through the server's internal ClusterIP Service when Kubernetes sandboxes are
enabled. Keep TLS end to end and preserve the sandbox's source IP. The
existing public listener still serves the UI, user API and browser WebSockets.

## Configure the CA

With `ORCH_ENVIRONMENT_KEY`, the first server generates a CA and stores it in
Postgres. A key derived from the settings encryption key seals the signing
key. Replicas share the CA and issue their own short-lived leaf certificates at
startup, then renew them in place. Back up the database and settings key
together. When rotating the settings key, configure
`ORCH_ENVIRONMENT_PREVIOUS_KEYS` on all servers during the rollout so they
can open and re-seal the same CA signing key.

To supply a dedicated self-signed CA, set `ORCH_RUNNER_CA_CERT` and
`ORCH_RUNNER_CA_KEY` to the PEM certificate and its matching unencrypted
private key. For mounted secrets, use `ORCH_RUNNER_CA_CERT_FILE` and
`ORCH_RUNNER_CA_KEY_FILE` with paths readable by the server. Use the same
CA on every server. A supplied CA bypasses generated CA storage. Treat its
signing key as a server secret. Only the public certificate goes to
sandboxes. The server requires the `openssl` executable, included in the
server image.

Set `ORCH_RUNNER_TLS_PORT` to change the listener port and
`ORCH_RUNNER_SERVER_URL` to advertise a different secure origin. Its DNS
name or IP address is included in the server certificate. A reverse proxy or
Service can forward TCP to the listener. Runners pinned to a different CA
must be replaced when switching CAs. Plan that replacement before the CA
expires. Changing just the leaf or re-sealing the same CA preserves trust.

## Upgrade existing sandboxes

1. Configure the settings encryption key or a supplied CA. Build and deploy
   the server and sandbox images from the same revision. For custom sandbox
   images, rebuild from the updated base.
2. Before starting the updated server, set `ORCH_RUNNER_TLS_MODE=compatibility`
   on every replica. In Compose, set it in `deploy/compose/.env`. With Helm,
   add it to the application Secret. Keep the existing endpoint and Kubernetes
   Service port reachable for old sandboxes. If you already set
   `ORCH_RUNNER_SERVER_URL`, update it to the new secure endpoint for new
   sandboxes. If you set `ORCH_KUBERNETES_SERVER_PORT` explicitly, update it to
   the TLS port on the server Pod so new sandbox NetworkPolicies allow it.
3. Replace the old sandboxes as sessions allow. New sandboxes use TLS throughout
   compatibility mode. Existing sandboxes keep their original URLs and can
   still reach the legacy plaintext listener. Plaintext runner traffic can
   be observed or modified by a network peer that can intercept it.
4. Set `ORCH_RUNNER_TLS_MODE=required` on every replica and restart the
   servers. This is the default for new installations. Plaintext runner
   HTTP and WebSocket requests are refused before token authentication.

`ORCH_RUNNER_TLS_MODE=off` is available for local development. It disables
the internal HTTPS listener and allows runner traffic on the public HTTP
listener. Sandboxes already using TLS need a replacement to use that mode.
