import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Removes the agent host execution mode: sessions always run their agent in
 * their sandbox.
 *
 * @remarks
 * - A session recorded as `agent_host` is set to `in_sandbox`. Its sandbox
 *   still has the runner it was started with, which runs the mode: such a
 *   session must be recreated (`docs/upgrade.md`).
 * - The leased turn mailboxes, and the gateway tokens issued to a host
 *   for one of their turns, are deleted.
 * - The mode is stripped from stored project settings and from the
 *   `session.attach` commands still stored for a runner, and the policy field
 *   that limited the modes from organization policies.
 *
 * Only data changes: a server of the previous version
 * still reads and writes `sessions.agent_execution_mode`, `agent_host_turns`
 * and the token columns `host_turn_id` and `host_connection_id`, so they
 * stay until a later release, and old replicas keep working during a
 * rolling upgrade (`docs/upgrade.md`). This version never reads them.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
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
