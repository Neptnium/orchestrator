import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Stores the installation's settings: behaviour an administrator changes in
 * the app, moved out of the server's environment. One row per setting that
 * has a value; a setting without a row has its default.
 *
 * `source` says where the value came from: `environment` (a copy of the
 * environment variable, which still decides), `imported` (taken from the
 * variable once, the row decides) or `user` (saved in the app).
 *
 * `installation_settings_imports` has one row per area whose values were
 * taken from the environment for good. It outlives the rows of the area: a
 * setting that moved at its default, or was reset since, has no row, and
 * its variable must not be imported later.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    create table installation_settings (
      key text primary key check (length(key) between 1 and 128),
      value jsonb not null,
      source text not null check (source in ('environment', 'imported', 'user')),
      updated_by uuid references users on delete set null,
      updated_at timestamptz not null default now()
    );
    create table installation_settings_imports (
      area text primary key check (length(area) between 1 and 64),
      imported_at timestamptz not null default now()
    );
  `.execute(db);
}

/**
 * Removes the stored settings: every setting is back to its default, or to
 * its environment variable while the server still reads it.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await db.schema.dropTable('installation_settings_imports').execute();
  await db.schema.dropTable('installation_settings').execute();
}
