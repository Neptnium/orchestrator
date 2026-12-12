import { type Kysely, sql } from 'kysely';

/**
 * S9: the public half of each sandbox's agent credential key.
 *
 * @remarks
 * The server seals the agent credential to it (docs/protocol.md, "Agent
 * credential"); the private half only exists in the container's environment.
 * A public key is not a secret. Sandboxes created before this migration have
 * none: their runners took the credential from their container environment.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table sandboxes add column agent_credential_key text`.execute(db);
}

/**
 * Removes the column.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table sandboxes drop column agent_credential_key`.execute(db);
}
