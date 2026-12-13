# Use

## Sessions

Open a project's board and create a task. Give the worker a prompt, follow its messages, and respond to permission requests in the session. See the [session lifecycle](/ARCHITECTURE.md#data-flow-of-a-session) for what happens from creation to stop.

## Reviews

Open the session's Review panel to review its pull request. Read [built-in review runs](/apps/server/README.md#built-in-review-runs) for how the reviewer gets its instructions and reports findings.

## Automations

Use session automation settings for [pull-request and CI follow-up](/docs/protocol.md#session-automation). Use [project automations](/docs/protocol.md#automations) for tasks triggered by a schedule or project event.

## Orchestrator

Open the project's [orchestrator chat](/docs/orchestrator.md) to coordinate worker sessions and follow their progress.
