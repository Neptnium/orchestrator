import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Longest wait of this migration for a lock, as a Postgres `lock_timeout`.
 * A budget or policy save holds the tables for milliseconds; a longer hold
 * fails the migration rather than keeping the server from starting.
 */
const LOCK_TIMEOUT = '5s';

/**
 * Moves the limits of things running at once out of the budgets and the
 * policy into Settings › Sandboxes › Running at once (the installation
 * settings `sandboxes.runningTotal`, `sandboxes.runningPerPerson`,
 * `sandboxes.runningPerProject`, `sandboxes.sessionsTotal`,
 * `sandboxes.sessionsPerPerson`).
 *
 * @remarks
 * Nothing gets looser. Each new setting takes the tightest of the values it
 * replaces, across every organization:
 *
 * | New setting                    | From                                                                 |
 * | ------------------------------ | -------------------------------------------------------------------- |
 * | `sandboxes.runningTotal`       | budget `organization` `concurrentSandboxes`                          |
 * | `sandboxes.runningPerPerson`   | budget `member` `concurrentSandboxes`, policy `sandboxConcurrency.perUser` |
 * | `sandboxes.runningPerProject`  | budget `project` `concurrentSandboxes`, policy `sandboxConcurrency.perProject` |
 * | `sandboxes.sessionsTotal`      | budget `organization` `concurrentSessions`                           |
 * | `sandboxes.sessionsPerPerson`  | budget `member` `concurrentSessions`                                 |
 *
 * A limit set for one member or one project becomes the limit of every
 * person or project, and the new limits count across the installation
 * instead of per organization: both only tighten. The values are stored with
 * the source `imported`, which the page shows as moved at the upgrade
 * (`docs/upgrade.md` asks the administrator to check them).
 *
 * The legacy values are then removed, and constraints refuse a real limit in
 * them: a server of the previous version, during a rolling upgrade, no
 * longer enforces the moved limits (it still enforces `sandboxes.maxRunning`,
 * read from the store), and its attempt to save one fails instead of being
 * ignored. Its ordinary saves keep working: it writes these fields as `null`
 * (budgets) or leaves them out (policy), which the constraints accept. The
 * tables are locked first (`organizations` then `budget_limits`, the order
 * a budget save takes them), so that no value is written between the read
 * and the removal.
 *
 * The migration does not take the settings lock: only servers of this
 * version write these five keys, and they write nothing before their
 * migrations end (Kysely serializes migrations); an existing row keeps the
 * smaller value. A server starting next to this one may hold that lock while
 * its import waits, so taking it here could wait for ever. Every lock wait
 * of the migration is bounded (`lock_timeout`, `LOCK_TIMEOUT`): a
 * transaction holding the tables longer makes the migration fail, and the
 * server with it, instead of hanging; the next start migrates again.
 *
 * The former `instance_policy_defaults` table is no longer read and is left
 * as it is.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  const { rows } = await sql<{ previous: string }>`
    select current_setting('lock_timeout') as previous,
      set_config('lock_timeout', ${LOCK_TIMEOUT}, true)`.execute(db);
  const previous = rows[0]?.previous ?? '0';
  // In the budget writer's order: a budget save holds its organization row
  // (FOR NO KEY UPDATE) before it writes budget_limits.
  await sql`lock table organizations, budget_limits in exclusive mode`.execute(db);
  await sql`
    with budgets as (
      select scope,
        (settings ->> 'concurrentSessions')::int as sessions,
        (settings ->> 'concurrentSandboxes')::int as sandboxes
      from budget_limits
    ), policies as (
      select (policy -> 'sandboxConcurrency' ->> 'perUser')::int as per_user,
        (policy -> 'sandboxConcurrency' ->> 'perProject')::int as per_project
      from organizations
    ), moved (key, value) as (
      values
        ('sandboxes.runningTotal',
          (select min(sandboxes) from budgets where scope = 'organization')),
        ('sandboxes.runningPerPerson', least(
          (select min(sandboxes) from budgets where scope = 'member'),
          (select min(per_user) from policies))),
        ('sandboxes.runningPerProject', least(
          (select min(sandboxes) from budgets where scope = 'project'),
          (select min(per_project) from policies))),
        ('sandboxes.sessionsTotal',
          (select min(sessions) from budgets where scope = 'organization')),
        ('sandboxes.sessionsPerPerson',
          (select min(sessions) from budgets where scope = 'member'))
    )
    insert into installation_settings (key, value, source, updated_by)
    select key, to_jsonb(value), 'imported', null from moved where value is not null
    on conflict (key) do update set
      value = case
        when jsonb_typeof(installation_settings.value) = 'number'
          then to_jsonb(least((installation_settings.value #>> '{}')::numeric, (excluded.value #>> '{}')::numeric)::int)
        else excluded.value
      end,
      updated_at = now()
  `.execute(db);
  await sql`
    update budget_limits set settings = settings - 'concurrentSessions' - 'concurrentSandboxes'
    where settings ?| array['concurrentSessions', 'concurrentSandboxes'];
    update organizations set policy = policy - 'sandboxConcurrency'
    where policy ? 'sandboxConcurrency';
    alter table budget_limits add constraint budget_limits_running_at_once_moved check (
      settings ->> 'concurrentSessions' is null and settings ->> 'concurrentSandboxes' is null
    );
    alter table organizations add constraint organizations_running_at_once_moved check (
      policy -> 'sandboxConcurrency' ->> 'perUser' is null
      and policy -> 'sandboxConcurrency' ->> 'perProject' is null
    );
  `.execute(db);
  // The migrations after this one run in the same transaction.
  await sql`select set_config('lock_timeout', ${previous}, true)`.execute(db);
}

/**
 * Drops the constraints. The moved limits stay in the installation settings;
 * the budgets and the policy do not get them back.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await sql`
    alter table budget_limits drop constraint budget_limits_running_at_once_moved;
    alter table organizations drop constraint organizations_running_at_once_moved;
  `.execute(db);
}
