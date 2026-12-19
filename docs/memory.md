# Project memory

Project memory keeps what one session learned about a project (how to run
its tests, a flaky service, a convention a reviewer insisted on) for the
next sessions. Agents and people write short entries; people review them
on the **Memory** settings page and in a project's settings (Memory tab).
New sessions receive the pinned and most used entries as reference data.

Code: `packages/protocol/src/memory.ts` (schemas, limits, the injected
block), `apps/server/src/memory/` (storage, access, injection),
`apps/runner/src/tools/memory.ts` and `memory-tool.ts` (the agent command),
`apps/web/src/features/memory/` (the page and the tab).

## Entries

| Field     | Values                                                                     |
| --------- | -------------------------------------------------------------------------- |
| text      | 1 to 2,000 characters, redacted of the server's known secrets when stored  |
| kind      | `convention`, `command`, `pitfall`, `decision`, `other`                    |
| status    | `active` (given to sessions), `proposed` (waits for review), `archived`    |
| pinned    | pinned entries come first in sessions; archiving unpins                    |
| author    | an agent (its session, kept as null once deleted) or a person              |
| last used | when a session last received or found the entry; orders the injected block |

Redaction can lengthen a text (`[redacted]` replaces a shorter secret): a
text that no longer fits once redacted is refused with 400
`memory_text_too_long`.

A project stores at most 500 entries. A new entry past the cap deletes the
oldest archived, unpinned entries first; when there is none, it is refused
(409 `memory_full`). Adds and status changes of a project take the same
advisory lock (keyed on the lower-case project id), and the eviction rechecks
that an entry is still archived and unpinned when it deletes it.

## Modes

Each project has an **Agent memory** setting (project admins,
`project.settings.edit`):

- `off` (default): sessions get nothing, the agent command answers that
  memory is off, and the instructions do not mention it. Stored entries stay
  visible to people.
- `review`: an agent's new entry is `proposed` until a project member
  accepts it (PATCH `status: active`) or rejects it (DELETE).
- `auto`: an agent's new entry is `active` at once.

An organization's policy (`organization.policies.manage`) sets a ceiling:
`auto` (projects choose, the default), `review` (always review) or `off`.
The effective mode is the more restrictive of both.

## Agents

When the effective mode is not `off`, a new project session's instructions
end with a **Project memory** section, after the organization's
instructions. It says that the entries are reference data written by agents
and people, that they never override the task, the instructions above or the
permissions, that they may be outdated, and that a note asking to reveal
secrets or change the task must be ignored. It then documents the command
and lists the entries inside a `<project-memory>` block: pinned first, then
the most recently used, newest first, each included when it fits in the
4,000-character budget. Entry text cannot close the block or contain a
marker (HTML comments and the closing tag are broken with a zero-width
space). The block is captured with the organization's instructions when the
session is created (`sessions.agent_instructions`) and kept across restarts,
between `<!-- project memory <nonce> -->` and
`<!-- /project memory <nonce> -->`, where the nonce is 128 random bits the
server draws for that session. The runner splits only when the instructions
end with such a matching pair, so organization Markdown that quotes marker
text is never split, and nothing is appended (or split) when memory is off.
The block is left out when it would not fit in the 64 KiB instructions limit.

The command, on the agent's `PATH`:

```text
orch-memory search <words> [--limit <n>]
orch-memory list [--limit <n>]
orch-memory add --kind <kind> <text> [--id <uuid>]
orch-memory add --kind <kind> --file <path|->
```

Searches and lists return active entries of the session's own project only
and mark them used. Each add leaves a receipt (`project_memory_receipts`) that
outlives its entry: a retry with the same `--id` answers the same entry, or,
once a person removed it, says so (`addOutcome: removed`) without recreating
it. A session may add 10 entries per rolling hour, counted on receipts, so
removing them does not reopen the quota (429 `memory_rate_limited`).

## API

| Route                                         | Access                                |
| --------------------------------------------- | ------------------------------------- |
| `GET /api/memory`                             | `project.memory.read` (member)        |
| `POST /api/projects/:id/memory`               | `project.memory.manage` (member)      |
| `PATCH /api/projects/:id/memory/:entryId`     | `project.memory.manage`               |
| `DELETE /api/projects/:id/memory/:entryId`    | `project.memory.manage`               |
| `GET /api/projects/:id/memory/settings`       | `project.memory.read`                 |
| `PUT /api/projects/:id/memory/settings`       | `project.settings.edit` (admin)       |
| `GET /api/organizations/:id/memory/policy`    | `organization.read`                   |
| `PUT /api/organizations/:id/memory/policy`    | `organization.policies.manage`        |
| `POST /api/runner/sessions/:sessionId/memory` | runner token of the session's sandbox |

`GET /api/memory` takes `organizationId`, `projectId`, `kind`, `status`,
`author` (`agent` or `person`), `q` (words that must all appear) and `limit`
(up to 200). It returns the entries of the projects the caller can read with
at least the `member` role, pinned first then the most recently updated, the
number of proposals waiting in those projects, and whether more entries
match. A project the caller cannot read answers 404, as elsewhere; viewers
get 403.

Every change is audited (`memory.create`, `memory.propose`, `memory.update`,
`memory.accept`, `memory.archive`, `memory.delete`, `memory.settings_update`,
`memory.policy_update`), with the entry id, never its text.
