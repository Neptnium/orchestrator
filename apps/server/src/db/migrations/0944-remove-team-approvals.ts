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
 *
 * A server of the previous version may still run while this does, and after
 * it (a rolling upgrade). Both cases end on the safe side:
 *
 * - `organizations` is locked first, in `ACCESS EXCLUSIVE` mode: the mode the
 *   constraint below needs anyway, taken before the first read so that no
 *   policy save falls between the copy to the projects and the removal. A
 *   save that is not committed yet makes this wait; the numbers it commits
 *   are the ones copied. Without the lock, the copy would read the policy as
 *   it was before that save, and the removal would then drop the higher
 *   number it committed.
 * - `project_team_grants` is not locked. The copy reads it in one statement.
 *   A grant removed meanwhile leaves the project with the number it was
 *   given, which is not lower; a grant added meanwhile is not counted, which
 *   is the removed behaviour and lowers nothing the copy computed.
 * - Afterwards a check constraint
 *   (`organizations_policy_team_approvals_check`) refuses a policy that holds
 *   a team number. A save of one from a server of the previous version fails
 *   instead of succeeding and being ignored: the administrator sets the
 *   project's number on this version. That server's ordinary saves hold no
 *   such field, or an empty one, and still succeed. A later release may drop
 *   the constraint, once no server of that version can run.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    lock table organizations in access exclusive mode;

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

    alter table organizations add constraint organizations_policy_team_approvals_check
      check (coalesce(policy -> 'teamApprovalsToMerge', '{}'::jsonb) = '{}'::jsonb);
  `.execute(db);
}

/**
 * Drops the constraint. The data is not put back: the numbers of the teams
 * are gone, and the projects keep the numbers they were given.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await sql`
    alter table organizations drop constraint if exists organizations_policy_team_approvals_check;
  `.execute(db);
}
