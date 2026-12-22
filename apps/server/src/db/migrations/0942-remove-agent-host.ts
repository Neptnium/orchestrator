import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Removes the agent host execution mode: sessions always run their agent in
 * their sandbox.
 *
 * @remarks
 * - A session recorded as `agent_host` is set to `in_sandbox`: its runner
 *   starts its own driver at the next wake. Its sandbox is marked
 *   `refresh_image`: the image it was started with has a runner that still
 *   runs the mode, so its next start takes the configured image of its
 *   driver.
 * - The leased turn mailboxes, and the gateway tokens issued to a host
 *   for one of their turns, are deleted.
 * - The mode is stripped from stored project settings and from the
 *   `session.attach` commands still stored for a runner, and the policy field
 *   that limited the modes from organization policies.
 *
 * Only data changes and an added column: a server of the previous version
 * still reads and writes `sessions.agent_execution_mode`, `agent_host_turns`
 * and the token columns `host_turn_id` and `host_connection_id`, so they
 * stay until a later release, and old replicas keep working during a
 * rolling upgrade (`docs/upgrade.md`). This version never reads them.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    alter table sandboxes add column refresh_image boolean not null default false;
    update sandboxes set refresh_image = true
    where id in (
      select sandbox_id from sessions
      where agent_execution_mode = 'agent_host' and sandbox_id is not null
    );
    update sessions set agent_execution_mode = 'in_sandbox'
    where agent_execution_mode = 'agent_host';

    delete from agent_host_turns;
    delete from model_gateway_tokens where host_turn_id is not null;

    update projects set settings = settings - 'agentExecutionMode'
    where settings ? 'agentExecutionMode';

    update runner_commands set command = command - 'agentExecutionMode'
    where command ? 'agentExecutionMode';

    update runner_tokens set scopes = array_remove(scopes, 'agent_host')
    where 'agent_host' = any(scopes);

    update organizations set policy = policy - 'allowedAgentExecutionModes'
    where policy ? 'allowedAgentExecutionModes';
  `.execute(db);
}

/**
 * Drops the image refresh flag. The removed mode and its stored values do
 * not come back; the legacy schema was kept, so an earlier server starts.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await sql`alter table sandboxes drop column refresh_image;`.execute(db);
}
