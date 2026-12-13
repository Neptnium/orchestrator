import { type Kysely, sql } from 'kysely';

/**
 * Fingerprints sandbox credentials and fences issuance after a lifecycle change.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table git_credential_issuances
      add column token_sha256 text,
      add column revocation_reason text;
    create index git_credential_issuances_revocable_idx
      on git_credential_issuances (project_id, owner_id)
      where revocation_reason is null and revocation_settled_at is null;
    create index git_credential_issuances_sandbox_idx
      on git_credential_issuances (sandbox_id)
      where revocation_reason is null and revocation_settled_at is null;
  `.execute(db);
}

/**
 * Removes credential fingerprints and lifecycle fences.
 *
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop index git_credential_issuances_revocable_idx, git_credential_issuances_sandbox_idx;
    alter table git_credential_issuances
      drop column token_sha256,
      drop column revocation_reason;
  `.execute(db);
}
