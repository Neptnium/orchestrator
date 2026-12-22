import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Turns the policy's pattern list of the hosts projects may add into one
 * choice: projects can add their own hosts, or cannot.
 *
 * @remarks
 * `organizations.policy.allowedExtraHosts` keeps its name and type, so a
 * server of the previous version reads and writes it during a rolling
 * upgrade: left out, projects can add their own hosts; `[]`, they cannot.
 * A non-empty list is removed (projects can add any host): an installation
 * that limited the hosts to some patterns now lets projects add others,
 * and a project whose hosts the list refused gets them
 * (`docs/upgrade.md`). An empty list, which refused every addition, stays
 * as it is. A list a server of the previous version writes after this
 * migration is read the same way (`StoredOrganizationPolicySchema`).
 *
 * The former `instance_policy_defaults` table is no longer read and is left
 * as it is.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    update organizations set policy = policy - 'allowedExtraHosts'
    where jsonb_typeof(policy -> 'allowedExtraHosts') = 'array'
      and jsonb_array_length(policy -> 'allowedExtraHosts') > 0
  `.execute(db);
}
