import { type Kysely, sql } from 'kysely';

/**
 * The manifests of GitHub App creations in progress (docs/protocol.md,
 * "GitHub: one-click App"): the server keeps each manifest with its flow's
 * state, and serves it once, from its own page, as the form the browser
 * posts to GitHub (the web app's policy forbids posting to another origin).
 *
 * @remarks
 * `served_at` makes that page single use. A row goes with its state
 * (`on delete cascade`), so the pruning of old states prunes these too. A
 * manifest is not a secret: no key, no token.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table github_manifest_forms (
      state_hash bytea primary key
        references source_control_states (state_hash) on delete cascade,
      manifest jsonb not null,
      served_at timestamptz
    );
  `.execute(db);
}

/**
 * Removes the table.
 *
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table github_manifest_forms`.execute(db);
}
