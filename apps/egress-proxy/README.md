# Egress proxy

The only way out of the restricted sandbox network (`ORCH_EGRESS_MODE=restricted`):
HTTP `CONNECT` by host name and absolute-form plain HTTP by URL host, no TLS
interception. It holds no policy: for each new destination it asks
the server (`POST /api/egress/decisions`) with the client's address and the
credential the server wrote to `ORCH_EGRESS_TOKEN_FILE` (for each connection,
and again every 60 s for an open tunnel), then resolves the name itself and connects
only to public addresses (or the operator's `ORCH_EGRESS_PRIVATE_NETWORKS`).

| File               | Role                                                                   |
| ------------------ | ---------------------------------------------------------------------- |
| `src/main.ts`      | Entry point of the image: configuration, listen, graceful stop         |
| `src/config.ts`    | `ORCH_EGRESS_*` variables                                              |
| `src/proxy.ts`     | `CONNECT` tunnels, plain HTTP forwarding, refusals with `Proxy-Status` |
| `src/decisions.ts` | The server's decision route, asked once per connection                 |
| `src/addresses.ts` | Which destination addresses may be connected to                        |
| `src/log.ts`       | JSON log lines                                                         |

`pnpm --filter @app/egress-proxy bundle` writes `dist/egress-proxy.mjs`, which
`images/egress-proxy/Dockerfile` runs. Deployment, the allowlist and what it does
not cover: [docs/docker.md](../../docs/docker.md), "Network egress".
