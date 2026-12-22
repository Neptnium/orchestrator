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
 * - A project in `ask` or `off` is unchanged: the option did nothing there.
 * - The option is then removed from every project's settings.
 * - A server of the previous version still running during a rolling upgrade
 *   reads the option as on where it is absent, so it asks for a review at
 *   least as often as this version; an option it saves again is ignored.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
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
      and settings -> 'merges' ? 'requireApprovedReview';
  `.execute(db);
}

/**
 * Nothing to undo: the option is gone, and the projects keep the number
 * they were given.
 */
export async function down(): Promise<void> {
  // Data only; see `up`.
}
