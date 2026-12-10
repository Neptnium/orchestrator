# Progress

## Milestones

| Milestone             | Status  | Verified by                              |
| --------------------- | ------- | ---------------------------------------- |
| M0 Repo skeleton      | done    | `pnpm install && pnpm lint && pnpm test` |
| M1 Protocol           | pending |                                          |
| M2 Server core        | pending |                                          |
| M3 Runner             | pending |                                          |
| M4 Docker sandbox     | pending |                                          |
| M5 Web app            | pending |                                          |
| M6 Compose + e2e      | pending |                                          |
| M7 Hardening          | pending |                                          |
| M8 Real agent drivers | pending |                                          |

## Log

- 2026-12-10 M0: pnpm workspace, TypeScript 5.9 strict, ESLint (TSDoc rules
  verified to flag undocumented exports), Prettier, Vitest, TypeDoc (no
  warnings), CI workflow, first drafts of the docs, pre-commit secret check
  (verified on fake values).

- 2026-12-10 M1: protocol package: event types and payload schemas, session/sandbox
  statuses with the status projection, runner commands and WebSocket messages,
  REST DTOs, SSE names; docs/protocol.md with an example of every message.

## Known issues

- None yet.
