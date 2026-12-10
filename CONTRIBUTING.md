# Contributing

## Local setup

Requirements: Node 24 (`.node-version`), pnpm 11 (`corepack enable` or a
global install), Docker with Compose v2.

```bash
pnpm install
pnpm hooks:install      # pre-commit secret check
pnpm lint && pnpm typecheck && pnpm test
```

## Branches and commits

- `main` is always green. Work on short-lived branches, open a pull request.
- [Conventional Commits](https://www.conventionalcommits.org/):
  `feat(server): ...`, `fix(runner): ...`, `docs: ...`, `test: ...`,
  `chore: ...`. English only.
- Every exported symbol carries a TSDoc comment; public methods of exported
  services are documented by convention.

## Tests

| Kind                           | Command                 | Needs                   |
| ------------------------------ | ----------------------- | ----------------------- |
| Unit                           | `pnpm test`             | nothing                 |
| Integration (Postgres, Docker) | `pnpm test:integration` | Docker                  |
| End to end                     | `pnpm e2e`              | Docker, free port 18080 |

## Adding an AgentDriver or a SandboxProvider

To be completed: see ARCHITECTURE.md, "The four interfaces".

## Renaming the project

To be completed at M7.

## License

TODO: the license is not chosen yet. Do not add a LICENSE file.
