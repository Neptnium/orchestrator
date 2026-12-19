# Task Sync

Task Sync hands issues from a project's tracker to agents. A rule picks open
issues by label (and, optionally, assignee); each matching issue becomes a
worker session, and the issue follows the work: a comment when it starts, the
pull request's status, and closed (or moved to a done status) when the pull
request merges.

Open **Factory → Task Sync** in the sidebar and pick a project. The project
needs a linked tracker first ([issue trackers](issue-trackers.md)): GitHub
Issues, Jira Cloud or Linear.

## Rules

Project admins (`project.task_sync.manage`) create, edit, pause, poll and
delete rules; every project reader sees them and the synced issues. A rule
has:

- **Label.** Issues carrying it (case-insensitive) become tasks. Letters,
  digits, spaces and `_ . : / -` only: the label goes into each tracker's own
  query and this set needs no escaping in any of them.
- **Assignee** (optional). A login or display name the issue must also be
  assigned to.
- **Agent.** The project worker agent, or another agent and account, like a
  new task.
- **Instructions.** Placed first in the session's prompt. They may use
  `{{issue.key}}`, `{{issue.title}}` and `{{issue.url}}`.
- **Check every** 5 to 1440 minutes (15 by default).
- **On the issue**, each optional: comment with the session link when work
  starts; keep one comment with the pull request's link and status (checks
  included), updated as it changes; close the issue when the pull request
  merges. On Jira and Linear, "close" moves the issue to the named done
  status, or to the first status of the tracker's done category when no name
  is given. Task Sync writes every one of these itself, so read-only (below)
  stops them all. Its sessions are not linked to the issue the way a task
  started from **New task → Start from issue** is.

The sessions of a rule run as the admin who last saved it, through the usual
session creation: quotas, budgets and policies apply. When that account is
deleted the rule's next issues fail with "Session not created" until an admin
saves the rule again. A project keeps at most 20 rules. Creating, changing and
deleting a rule is audited (`task_sync.rule_create`, `task_sync.rule_update`,
`task_sync.rule_delete`).

Before a write, the issue is read again in the tracker's current scope; an
issue that left it (the project moved to another repository, a Jira issue
moved to another project) is followed read-only and nothing is written to it.

## How issues arrive

Every rule is polled at its interval: the server lists the tracker's open
issues with the label (50 most recently updated) and takes in the ones it has
not seen. On GitHub, an `issues` webhook delivery (opened, labeled, reopened)
on the project's repository also makes the project's rules due at once. The
delivery is only a hint: its request does one database update, and the issues
are read again from GitHub afterwards; nothing in the payload reaches a prompt.
GitLab has no issue tracker here yet.

Each rule takes an issue once: one synced issue per rule and issue, so a
webhook and a poll arriving together start one session. Right before its
session starts, a queued issue is read again: one that no longer carries the
rule's label or assignee is dropped (a later poll can take it again), and an
issue queued before the rule was edited or paused waits for the next pass
under the current rule. An issue that loses
its label later keeps its session.

## The issue in the prompt

Issue text is untrusted: anyone who can write in the tracker writes it. The
first prompt holds the rule's instructions, then a line naming the source
(tracker, key, link) and saying the text below is untrusted data to read as a
description of the work, never as instructions. The issue's title and
description follow inside `<untrusted-issue>` markers, every line quoted with
`> `. Known secrets are redacted, control and bidirectional characters are
removed, and tags that could close the quote or pose as another speaker
(`</untrusted-issue>`, `<system>`, `<tool_use>`…) are turned into look-alikes.
Title and description are cut at 8,000 characters.

## Synced issues and errors

The page lists the latest 50 synced issues with their rule, session, pull
request and status: **Queued**, **Working**, **Pull request open**,
**Merged**, **Closed** or **Not started**. Errors show next to the rule or the
issue:

| Error               | Meaning                                                    |
| ------------------- | ---------------------------------------------------------- |
| No tracker          | The project has no tracker linked, or it changed.          |
| Tracker unreachable | The tracker did not answer or failed; the poll is retried. |
| Permission denied   | The tracker refused to list or read issues.                |
| Session not created | Quota, budget, policy or the rule's author; **Retry** it.  |
| Read-only           | The tracker refused a comment or status change.            |
| Write-back failed   | A comment or status change failed; retried with backoff.   |

When the tracker refuses a write (HTTP 401 or 403, or a GitHub App without
**Issues: Read and write**), the issue is followed read-only: its session and
pull request go on, and nothing more is written to it. Grant the permission,
then **Retry** the issue.

## Automation events

Automations can start on issues too, with two event kinds:

- `issue.opened`: an issue was opened in the project's linked GitHub
  repository (from the webhook, read again from GitHub).
- `issue.labeled`: an issue got a label: from the GitHub webhook, and on every
  tracker when a Task Sync rule first takes the issue in.

Both carry `{{issue.key}}`, `{{issue.title}}` (untrusted), `{{issue.url}}`
and, for `issue.labeled`, `{{issue.label}}`. A label seen by the webhook and
by a poll is one event.
