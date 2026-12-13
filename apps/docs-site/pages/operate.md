# Operate

## Backups

Back up Postgres, your configured blob store, and the installation configuration. Keep a recoverable copy of the [encryption key](/README.md#encryption-key) with the database backup. Include sandbox workspace storage if you need to recover those workspaces.

## Upgrades

Read the release notes for the version you are installing and take a backup before replacing the server image. Follow the [Compose](/docs/install.md#docker-compose) or [Helm](/docs/install.md#kubernetes-with-helm) instructions for your deployment. Check the [agent image upgrade notes](/docs/real-agents.md#upgrading) if you use the real-agent image.

## Observability

Use the [observability guide](/docs/observability.md) to configure health checks, Prometheus metrics, or OpenTelemetry traces.

## Scaling

Read the [multi-server architecture](/ARCHITECTURE.md#several-servers) and [Compose multi-server example](/docs/docker.md#several-servers) for shared Postgres, Redis, and object storage configuration.
