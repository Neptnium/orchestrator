# @app/protocol

Shared types and runtime schemas (zod) for everything that crosses a process
boundary: session events, runner ↔ server WebSocket messages, and REST DTOs.
Every other package depends on it.

- `pnpm --filter @app/protocol test` — unit tests.
- `pnpm --filter @app/protocol build` — emits `dist/`.

Inside the monorepo, TypeScript and Vitest resolve this package to `src/`
through the `@app/source` export condition, so no build is needed for
typecheck, lint or tests. Runtime imports (Node, Docker images) use `dist/`.
See `docs/protocol.md` at the repository root.
