import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Removes the project option "Require an approved review"
 * (`settings.merges.requireApprovedReview`): the agent's automatic merges
 * need the same approvals to merge as every other merge from the product,
 * and 0 means none.
 *
 * @remarks
 * The option asked for one approval of the head before the agent merged
 * under `auto`, and it was on by default. So that these projects keep that
 * review, a project whose agent merges are `auto` and whose option was on
 * (or never saved) gets at least 1 as its own approvals to merge
 * (`settings.merges.approvalsToMerge`). From then on the merge button of
 * these projects needs that approval too: one number for everyone.
 *
 * - A project in `auto` with the option off keeps merging without a review.
 * - A project in `ask` or `off` keeps its number: the option did nothing
 *   there.
 * - Where the option was on, it is removed from the settings. Where it was
 *   off, it is left: this version ignores it, and a server of the previous
 *   version, which reads its absence as "on", keeps reading "off".
 *
 * A server of the previous version may still run while this does, and after
 * it (a rolling upgrade). It writes the option back, on or off, with every
 * save of a project's settings. Both cases end on the safe side:
 *
 * - `projects` is locked first, in `ACCESS EXCLUSIVE` mode: the mode the
 *   constraint below needs anyway, taken before the first read so that no
 *   save of a project's settings falls between the reads and the writes. A
 *   save that is not committed yet makes this wait; what it commits is what
 *   is read.
 * - Afterwards a check constraint (`projects_settings_approved_review_check`)
 *   refuses the one combination that would mislead: agent merges `auto`,
 *   the option on, and fewer than 1 approval to merge. A server of the
 *   previous version that switches a project to `auto` with the option on,
 *   or ticks the option again, fails instead of storing a requirement this
 *   version does not apply: the administrator sets "Approvals to merge" on
 *   this version. Its other saves still succeed: the option off, another
 *   mode, or the option on with at least 1 approval (both versions then wait
 *   for a review).
 * - One case fails that was not a change of the option: after a server of
 *   this version saved the settings of a project in `auto` with no approval
 *   to merge, the option it had left off is gone, a server of the previous
 *   version reads it as on, and its next save of that project is refused.
 *   That server would require a review this version does not: failing is
 *   the safe side.
 *
 * A later release may drop the constraint and the options left off, once no
 * server of the previous version can run.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    lock table projects in access exclusive mode;

    update projects
    set settings = jsonb_set(settings, '{merges,approvalsToMerge}', '1'::jsonb)
    where jsonb_typeof(settings -> 'merges') = 'object'
      and settings #>> '{merges,agentMerges}' = 'auto'
      and coalesce(settings #> '{merges,requireApprovedReview}', 'true'::jsonb) <> 'false'::jsonb
      and case
        when jsonb_typeof(settings #> '{merges,approvalsToMerge}') = 'number'
          then (settings #>> '{merges,approvalsToMerge}')::numeric
        else 0 end < 1;

    update projects
    set settings = settings #- '{merges,requireApprovedReview}'
    where jsonb_typeof(settings -> 'merges') = 'object'
      and settings -> 'merges' ? 'requireApprovedReview'
      and settings #> '{merges,requireApprovedReview}' <> 'false'::jsonb;

    alter table projects add constraint projects_settings_approved_review_check check (
      not coalesce(
        settings #>> '{merges,agentMerges}' = 'auto'
          and settings #> '{merges,requireApprovedReview}' = 'true'::jsonb
          and case
            when jsonb_typeof(settings #> '{merges,approvalsToMerge}') = 'number'
              then (settings #>> '{merges,approvalsToMerge}')::numeric < 1
            else true end,
        false
      )
    );
  `.execute(db);
}

/**
 * Drops the constraint. The data is not put back: the options that were on
 * are gone, and the projects keep the numbers they were given.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await sql`
    alter table projects drop constraint if exists projects_settings_approved_review_check;
  `.execute(db);
}
