import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Removes the approvals to merge per team (`teamApprovalsToMerge` of the
 * organization's policy): the approvals a merge needs are the organization's
 * number and the project's own, the larger of the two.
 *
 * @remarks
 * A team's number applied to every project the team is granted on. So that
 * no project needs fewer approvals after the upgrade, each project first
 * gets, as its own number (`settings.merges.approvalsToMerge`), the highest
 * number of the teams granted on it, when that is more than it already asks
 * for. Its other merge settings are kept. Then the field is dropped from the
 * policy.
 *
 * - A team's number that is not a whole number from 0 to 99 is ignored, and
 *   a number above 10 (the most a project takes) counts as 10.
 * - A grant added after the upgrade no longer changes what a project needs:
 *   that is the removed behaviour.
 * - A server of the previous version still running during a rolling upgrade
 *   reads no team number once this ran; if it saves one again, this version
 *   ignores it when it reads the policy (`RETIRED_POLICY_FIELDS`).
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    with team_numbers as (
      select o.id as organization_id, entry.key as team_id,
        least((entry.value #>> '{}')::int, 10) as approvals
      from organizations o
      cross join lateral jsonb_each(
        case when jsonb_typeof(o.policy -> 'teamApprovalsToMerge') = 'object'
          then o.policy -> 'teamApprovalsToMerge' else '{}'::jsonb end
      ) as entry
      where jsonb_typeof(entry.value) = 'number' and (entry.value #>> '{}') ~ '^[0-9]{1,2}$'
    ),
    needed as (
      select g.project_id, max(t.approvals) as approvals
      from project_team_grants g
      join team_numbers t
        on t.organization_id = g.organization_id and t.team_id = g.team_id::text
      group by g.project_id
    )
    update projects p
    set settings = jsonb_set(
      jsonb_set(
        p.settings,
        '{merges}',
        case when jsonb_typeof(p.settings -> 'merges') = 'object'
          then p.settings -> 'merges' else '{}'::jsonb end
      ),
      '{merges,approvalsToMerge}',
      to_jsonb(n.approvals)
    )
    from needed n
    where p.id = n.project_id
      and jsonb_typeof(p.settings) = 'object'
      and n.approvals > case
        when jsonb_typeof(p.settings #> '{merges,approvalsToMerge}') = 'number'
          then (p.settings #>> '{merges,approvalsToMerge}')::numeric
        else 0 end;

    update organizations set policy = policy - 'teamApprovalsToMerge'
    where policy ? 'teamApprovalsToMerge';
  `.execute(db);
}

/**
 * Nothing to undo: the numbers of the teams are gone, and the projects keep
 * the numbers they were given.
 */
export async function down(): Promise<void> {
  // Data only; see `up`.
}
