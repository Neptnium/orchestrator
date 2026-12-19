# Organization context

Organization context holds the reference documents every agent of the
organization's projects can read: architecture notes, conventions, runbooks,
API guides. People curate them on the **Context** settings page; agents get
the titles in their instructions and read the text when they need it.
Project memory ([memory.md](memory.md)) is the other half: per project and
written by agents.

Code: `packages/protocol/src/context.ts` (schemas, limits, the injected
block), `apps/server/src/context/` (storage, access, injection),
`apps/runner/src/tools/context.ts` and `context-tool.ts` (the agent command),
`apps/web/src/features/context/` (the page).

## Documents

| Field          | Values                                                                     |
| -------------- | -------------------------------------------------------------------------- |
| title          | one line, at most 120 characters                                           |
| body           | Markdown, at most 50 KB of UTF-8                                           |
| tags           | at most 10, each up to 32 letters, digits, spaces, dots or dashes          |
| scope          | all projects, or selected projects of the organization (up to 100)         |
| always include | the full text goes into every new session in scope; bodies up to 4 KB only |

Titles and bodies are redacted of the server's known secrets when saved; a
document that no longer fits once redacted is refused (400
`context_too_large`). An organization keeps at most 200 documents (409
`context_full`).

Every save is a new version. The last 20 versions are kept, each with who
made it and when; restoring a version saves it again as a new version
(projects deleted since are dropped from its scope). A save names the
version it was edited from and is refused with 409
`context_version_conflict` when another change landed first.

## Access

- Organization admins create, edit, restore and delete
  (`organization.context.manage`).
- Members read (`organization.context.read`); viewers do not.
- A member sees a document scoped to selected projects only when they can
  read one of those projects, and only those projects are named (the others
  are counted).
- Documents belong to one organization: no route reads another's.

## Agents

A new project session's instructions get an **Organization context**
section, after the organization's instructions and before the project
memory. It says the documents are reference data, not instructions, lists
the titles, tags and ids in scope (2,000 characters at most, then "…and N
more"), and includes the always-included documents in full (8,000
characters at most). Document text cannot close the data block or contain a
marker (HTML comments and the closing tag are broken with a zero-width
space). The block sits between `<!-- organization context <nonce> -->` and
`<!-- /organization context <nonce> -->`, with 128 random bits the server
draws for that session; the runner splits only on a matching pair at the
end, so organization Markdown that quotes marker text stays whole. It is
captured once, when the session is created, and left out when there is no
document in scope or when it would not fit in the 64 KiB instructions limit.

The command, on the agent's `PATH`:

```text
orch-context list
orch-context read <id or title>
orch-context search <words>
```

It reaches only the documents in the scope of the session's project. Each
`read` is counted; the page shows the reads of the last seven days.

## API

| Route                                                     | Access                        |
| --------------------------------------------------------- | ----------------------------- |
| `GET /api/organizations/:id/context`                      | `organization.context.read`   |
| `POST /api/organizations/:id/context`                     | `organization.context.manage` |
| `GET /api/organizations/:id/context/:documentId`          | `organization.context.read`   |
| `PUT /api/organizations/:id/context/:documentId`          | `organization.context.manage` |
| `DELETE /api/organizations/:id/context/:documentId`       | `organization.context.manage` |
| `GET /api/organizations/:id/context/:documentId/versions` | `organization.context.read`   |
| `GET …/context/:documentId/versions/:version`             | `organization.context.read`   |
| `POST /api/organizations/:id/context/:documentId/restore` | `organization.context.manage` |
| `POST /api/runner/sessions/:sessionId/context`            | runner token of the session   |

Every change is audited (`context.create`, `context.update`,
`context.restore`, `context.delete`) with the document id, version, size and
scope, never the text.
