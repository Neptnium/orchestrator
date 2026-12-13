# CI runners

CI uses GitHub-hosted `ubuntu-latest` runners when the repository variable
`CI_RUNS_ON` is unset. To use self-hosted runners, set the variable to a JSON
array of labels. GitHub assigns each job to a runner that matches every label.

## Provision self-hosted runners

- Use Linux x64 (for example Debian 13 or Ubuntu 24.04) with an up-to-date
  GitHub Actions runner. Start with **4 vCPUs, 8 GiB RAM and 50 GiB free disk per
  runner** for the workspace, tool and package caches, and Docker images.
- Give each runner its own installation and work directories. Use a dedicated
  account and host or VM for CI. Install Docker Engine and its CLI, and verify
  that the runner account can run `docker info` without `sudo`. Keep Docker's
  published loopback ports local to the runner.
- Install Git, Bash, curl, jq, tar and standard Linux utilities, including
  `sha256sum` and `unzip`. Allow outbound access to GitHub Actions and its cache,
  the package registry, Node.js downloads, the Helm download and the Docker
  registries used by the integration fixtures. The pinned setup actions install
  the Node 24 and pnpm 11 versions from `.node-version` and `package.json`.
- Preinstall Chromium or Chrome for the unit job. On Debian, an administrator can
  run `apt-get update && apt-get install -y chromium-headless-shell` as root
  when provisioning the runner image. On Ubuntu x64, an administrator can
  install the official Google Chrome Stable Debian package. Verify that the
  runner account can execute the browser, for example
  `command -v chromium-headless-shell` or `command -v google-chrome`. The real-browser
  tests use the executable discovered by the runner's browser lookup. The
  workflow checks for it before running unit tests.
- Register **five runner instances** with the same labels to run lint/docs,
  unit/build and the three integration shards concurrently for one workflow
  run. Changed files and the final `check` use the same pool. With fewer runners,
  eligible jobs queue.

Each checkout cleans the workspace before use. The pnpm store cache works on
both runner types, and the jobs install from the frozen lockfile. Each shard
gets a Postgres service on a random loopback port and an Actions-managed
network. Actions tears down the service and its network at the end of the job.
Postgres, Redis and MinIO test data use tmpfs mounts. An `always()` step removes
leftover integration fixtures with both `orch.managed=test` and the shard's
unique `orch.ci-job` label. New pushes cancel the older run for the same PR.

## Fork pull requests

While the repository is public, go to **Settings → Actions → General** and
select **Require approval for all outside collaborators** under fork workflow
approval. GitHub also calls this option **Require approval for all external
contributors**. Review the exact PR revision, including workflow and script
changes, before approving it. A fork can propose workflow changes, so repository
approval is needed even with job-level guards. For the public cutover test, use
isolated runners and run CI on a trusted branch in this repository.
[GitHub repository Actions settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#controlling-changes-from-forks-to-workflows-in-public-repositories)

With `CI_RUNS_ON` set, the test jobs skip fork PRs even after approval. The
final `check` runs on a GitHub-hosted runner and fails when those jobs were
skipped. A maintainer can review the revision and run CI from a trusted branch
in the repository. When private, keep fork PR workflows disabled unless needed.
If enabling them, require approval and keep write tokens and secrets disabled.

## Switch over or roll back

1. Provision the runners and confirm they show as **Idle** under **Settings →
   Actions → Runners**. Apply the public-fork approval setting above before
   bringing the self-hosted runners online.
2. Go to **Settings → Secrets and variables → Actions → Variables → New
   repository variable**. Set `CI_RUNS_ON` to
   `["self-hosted","linux","x64"]`. If the runners also carry a repository-specific
   label such as `ci`, append it to the array to select that pool.
3. Queue a fresh CI run by pushing to a PR branch in this repository. Open a
   run that includes code jobs and confirm that all seven jobs used the
   intended runners and that the final `check` passed.
4. Make the repository private. Queue another CI run to confirm the same pool
   picks up its jobs.

To roll back, delete `CI_RUNS_ON` in the same **Variables** tab and queue a fresh
run. The jobs return to GitHub-hosted `ubuntu-latest`. Private repositories
need GitHub-hosted Actions minutes or billing available for this path.
