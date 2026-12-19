# Usage and limits

Organization owners and admins (`budgets.read`) see the organization's usage
in Settings, "Usage and budgets"; `budgets.manage` edits the limits. Other
members get 403 from every route below.

## The usage page

- **Period**: today (by hour), the last 7 or 30 days, this month, or a
  custom range of up to 366 days (by day). Periods follow the organization's
  report time zone (`UTC` until an admin picks one in the organization's
  limits).
- **Filters**: project, member (the session owner), provider (the agent
  driver), model and agent account. Every aggregate honours them.
- **Tiles**: tokens (input and output), cache reads and writes, estimated
  cost, turns and gateway requests, sessions, active members, each with the
  change from the previous period of the same length.
- **Chart**: tokens (or cost) per hour or day, stacked by provider, model,
  member or project; the 7 largest stacks are drawn, the rest is "Other".
- **Breakdown tables**: members, agent accounts (with the plan meters of the
  accounts the viewer may see: 5-hour and weekly windows, reset time),
  projects, models and the top 25 sessions. Columns sort; a name narrows the
  page to it (a member shows their projects, an account who used it).
- **Export CSV** downloads the current table; "Monthly ledger" keeps the
  per-day export of the budget ledger (`GET .../usage/export`).

Input counts what budgets count: for Anthropic gateway requests it includes
the cache reads and writes, which the cache columns show apart. Usage a
driver reports itself has no cache split. The estimated cost applies the
organization's blended rates (USD per million input and output tokens).

## Data

`usage_facts` holds organization usage summed per 15-minute bucket, session,
member, project, agent account, driver and model. Fifteen minutes divide every
real time zone offset, so local hours and days are exact. Completed turns and
gateway requests write it in the same transaction as `budget_usage_daily`;
turn rows and request rows never share a row (`source`), so the two writers
cannot deadlock. Like the ledger, the facts keep their identities after a
session, project or member is deleted, and are not pruned by retention. The
migration backfills them from the retained turns and gateway requests.

The page runs one SQL statement over an index range of
`(organization_id, bucket)`; with 100k turns it answers in well under a second
(`apps/server/test/usage-insights.int.test.ts`).

## Limits

| Scope         | Tokens and USD, daily and monthly | Concurrent sessions | Concurrent sandboxes |
| ------------- | --------------------------------- | ------------------- | -------------------- |
| Organization  | yes                               | yes                 | yes                  |
| Project       | yes                               | no                  | yes                  |
| Member        | yes                               | yes                 | yes                  |
| Agent account | yes                               | no                  | no                   |

An agent account limit caps one connected account or organization key across
every session that bills it: turns of sessions whose owner selected the
account, and gateway requests made with it.

- **Windows**: daily limits reset at midnight UTC, monthly limits on the first
  of the month (UTC), whatever the report time zone.
- **Soft threshold** (`softPercent`, 80 by default): owners and admins (plus
  the member for a member limit, and the account's owner for a personal
  account) get one notification per scope and window, and the composer shows
  a warning (`GET /api/sessions/:id/usage-limits`).
- **Hard limit**: prompts, queued turns (runner admission) and gateway
  requests are refused with HTTP 429 `budget_exhausted`; the message names
  the limit, its scope and its reset, for example `The agent account "Shared
key" daily token limit (1,000,000) has been reached. It resets at
2026-12-20 00:00 UTC.` The body also carries `scope`, `scopeId`, `window`,
  `unit`, `limit` and `resetsAt`.
- Admins can always raise or remove a limit; every change is audited
  (`budget.update`, with the old field names `monthlyUnits` and the new
  `dailyUnits`, `dailyUsd` and, for the organization, `timeZone`).

## API

| Route                                                                   | Access           |
| ----------------------------------------------------------------------- | ---------------- |
| `GET /api/organizations/:id/usage/insights?preset=30d&stackBy=provider` | `budgets.read`   |
| `GET /api/organizations/:id/usage` (monthly ledger report)              | `budgets.read`   |
| `GET /api/organizations/:id/usage/export`                               | `budgets.read`   |
| `PUT /api/organizations/:id/usage/limits/:scope/:scopeId`               | `budgets.manage` |
| `GET /api/sessions/:id/usage-limits`                                    | session readers  |

Schemas: `UsageInsightsQuerySchema`, `UsageInsightsSchema`,
`UpdateBudgetSchema` and `UsageLimitStatusSchema` in
`packages/protocol/src/budgets.ts`.
