# Contributing

## Local setup

Requirements: the exact Node release in `.node-version`, the pnpm release
in `package.json` (`corepack enable` or a global install), and Docker with
Compose v2.

```bash
pnpm install
pnpm hooks:install      # pre-commit secret check
pnpm lint && pnpm typecheck && pnpm test
```

CI reads `.node-version`. Update the Node version, the base image tag and
multi-architecture digest in both Dockerfiles, the OCI base name labels,
and the sandbox's Debian snapshot and apt package pins together. Verify
that the pinned apt packages resolve against the new base. Pin GitHub
Actions to full commit SHAs with their release tags in comments. `pnpm lint`
checks these pins.

The TypeDoc patch in `patches/` keeps package discovery working with the
patched minimatch release. Remove it and the TypeDoc override in
`pnpm-workspace.yaml` once an upstream TypeDoc release supports minimatch 11.

## Branches and commits

- `main` is always green. Work on short-lived branches, open a pull request.
- [Conventional Commits](https://www.conventionalcommits.org/):
  `feat(server): ...`, `fix(runner): ...`, `docs: ...`, `test: ...`,
  `chore: ...`. English only.
- Every exported symbol carries a TSDoc comment; public methods of exported
  services are documented by convention.

## Tests

| Kind                           | Command                                      | Needs                   |
| ------------------------------ | -------------------------------------------- | ----------------------- |
| Unit                           | `pnpm test`                                  | nothing                 |
| Integration (Postgres, Docker) | `pnpm test:integration`                      | Docker                  |
| End to end                     | `lockf -k /tmp/orch-e2e.lock scripts/e2e.sh` | Docker, free port 18080 |

The e2e uses a fresh `orch-e2e-<run>` Compose project, instance and image
namespace each time. It checks ownership labels and removes the run's Docker
resources on exit. On a shared host, use the machine-wide lock shown above.
Have the pinned Postgres and socket-proxy images from
`deploy/compose/docker-compose.yml` available locally before starting. The
e2e reuses those dependencies without pulling shared image tags.

Run the browser smoke test locally with Chromium. It runs the API scenario
first, then opens the web app served by the same stack. It covers the desktop
session lifecycle at 1440 × 940 and the mobile drawer, panel and messaging at
390 × 844. It runs separately from `pnpm test` and CI.

```bash
pnpm --filter @app/web exec playwright install chromium   # once
lockf -k /tmp/orch-e2e.lock pnpm e2e:ui
```

On a browser failure, the command prints the temporary diagnostics directory
after Docker cleanup. It contains the failing step, browser console and a
screenshot if Chromium opened a page.

## Adding an AgentDriver

Drivers live in `apps/runner/src/drivers/`. The interface is
`apps/runner/src/drivers/agent-driver.ts`; `fake-agent-driver.ts` is the
reference implementation.

1. Add the driver id to `AGENT_DRIVER_IDS` in
   `packages/protocol/src/common.ts` (and to `docs/protocol.md`).
2. Implement `AgentDriver`: `startSession(ctx)` returns an `AgentSession`
   whose `runTurn(turn)` emits structured events through `turn.emit(...)`
   (assistant/reasoning deltas, tool calls and results, errors), asks for
   permission with `await turn.requestPermission(...)`, honours
   `turn.signal` (cancel), and resolves with `{ stopReason, usage }`. Never
   emit `turn.started`, `turn.completed` or permission events yourself: the
   runner's turn wrapper does it, so every driver produces the same shape.
3. Register it in the driver registry (`createDriver`).
4. If it needs a CLI, add it to a sandbox image variant (pinned version).
5. Test it with the runner's in-process fake server (see
   `apps/runner/test`), with a mocked transport for the agent itself.

## Adding a SandboxProvider

The interface is `apps/server/src/sandbox/sandbox-provider.ts`;
`docker-sandbox-provider.ts` is the reference implementation.

1. Implement every method idempotently (jobs are retried after crashes) and
   label every resource with `orch.managed`, `orch.instance` and
   `orch.sandbox.id` so `list` and cleanup never touch foreign resources.
2. Never offer exec or attach: the runner dials out.
3. Add a value to `ORCH_SANDBOX_PROVIDER` in `apps/server/src/config/config.ts`
   and select the implementation in `apps/server/src/main.ts`.
4. Add an integration test modelled on
   `apps/server/src/sandbox/docker-sandbox-provider.int.test.ts`.

The EventBus (`apps/server/src/bus`) and BlobStore (`apps/server/src/blob`)
follow the same pattern: interface file, implementation, config value,
selection in `apps/server/src/app.module.ts`.

## Adding a git host

The interface is `apps/server/src/git-host/git-host-provider.ts`;
`apps/server/src/github/github-git-host-provider.ts` is the reference
implementation (docs/github.md).

1. Implement `GitHostProvider`. Every failure is a `GitHostError` with one
   of its kinds; no message, log line or error may carry a credential.
2. Issue credentials for one repository and exactly the permissions asked.
   Refuse when the host cannot limit them: never return a broader one.
3. Add a value to `ORCH_GIT_HOST` and the host's settings in
   `apps/server/src/config/config.ts`, register its secrets in
   `apps/server/src/common/secrets.ts`, and add a branch in
   `apps/server/src/git-host/create-git-host-provider.ts`.
4. Test against an in-process fake of the host, modelled on
   `apps/server/test/fake-github.ts`. No test may call the real service.

## Preparing a release

1. Set `PRODUCT_VERSION` in `packages/protocol/src/product-version.ts` to the
   target semantic version (`X.Y.Z`). The tag is `vX.Y.Z`, and the GHCR tags
   and packaged chart use `X.Y.Z`.
2. Generate a changelog section from the Conventional Commits subjects with
   `node scripts/release.mjs changelog vX.Y.Z vPREVIOUS..HEAD`. For the first
   release, omit the range to include all history. Put the section after
   `# Changelog` in `CHANGELOG.md`. Add any operator-facing notes under that
   section and format the file with `pnpm exec prettier --write CHANGELOG.md`.
   `node scripts/release.mjs notes vX.Y.Z` checks and prints the release body.
3. Merge the changes and verify the release dry run. The owner tags the chosen
   commit on `main` and pushes that tag explicitly. For the first release,
   run `git tag -a v0.1.0 <main-commit> -m 'v0.1.0'` followed by
   `git push origin refs/tags/v0.1.0`. The workflow publishes the multi-architecture
   images and attaches the chart and Compose bundle to the GitHub release. A
   CLI bundle is built when the tagged tree contains `apps/cli`.
4. On first publication, make the GHCR packages public so installations can
   pull them anonymously. Check that the release includes the expected
   assets and that each versioned image has `linux/amd64` and `linux/arm64`
   manifests.

## Renaming the project

"Orchestrator" is a working name. The name is defined in two places only:

1. `packages/protocol/src/naming.ts`: `APP_DISPLAY_NAME` (UI, page title,
   PWA manifest name) and `APP_SLUG` (PWA short name, other machine uses).
2. `deploy/compose/.env.example` (and your `.env`): `ORCH_APP_SLUG`, the
   Compose project name. The instance id, sandbox network and server image
   derive from this slug. For an additional installation on the same Docker
   host, also set `ORCH_SANDBOX_IMAGE_PREFIX` to its slug and choose a free port.

Then, by hand, because they are prose or external:

3. The title line of `README.md` and the GitHub repository name.
4. `typedoc.json` `name`.
5. The public GHCR image references in Compose, Helm, the installer and the
   package smoke checks, and the GitHub release links in the install guide.
6. Search for leftovers: `git grep -i orchestrator` should only show prose
   that you choose to keep.

What does not change: npm scope `@app/*`, env prefix `ORCH_`, Docker label
prefix `orch.`, container prefix `orch-sbx-`, table names and API routes are
neutral on purpose. Renaming `ORCH_APP_SLUG` on an existing installation
renames the compose volumes: back up Postgres first (`pg_dump`) or keep the old
slug.

## License

TODO: the license is not chosen yet. Do not add a LICENSE file.
