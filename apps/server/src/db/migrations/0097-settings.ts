import { type Kysely, sql } from 'kysely';

/**
 * Project settings: whether a project follows its repository's default
 * branch, its environment variables (values encrypted by the server) and
 * its cues.
 *
 * @remarks
 * Existing projects keep the branch they were created with
 * (`default_branch_auto` false). The settings themselves stay in the
 * `projects.settings` JSON column of `0005-projects`.
 *
 * `project_environment` never holds a value in clear: `value_encrypted` is
 * the AES-256-GCM envelope of `environment-cipher.ts` (null for an empty
 * value), `key_id` names the key that sealed it, and `value_length` (UTF-16
 * code units, as `environmentLength` counts) lets the limits be checked
 * without decrypting.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table projects add column default_branch_auto boolean not null default false;

    create table project_environment (
      project_id uuid not null references projects (id) on delete cascade,
      name text not null,
      value_encrypted bytea,
      key_id text,
      value_length integer not null check (value_length >= 0),
      updated_at timestamptz not null default now(),
      primary key (project_id, name),
      check ((value_length = 0) = (value_encrypted is null)),
      check ((value_encrypted is null) = (key_id is null))
    );

    create table cues (
      id uuid primary key,
      project_id uuid not null references projects (id) on delete cascade,
      name text not null,
      kind text not null check (kind in ('prompt', 'command')),
      body text not null,
      description text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create index cues_project_created_idx on cues (project_id, created_at, id);
  `.execute(db);
}

/**
 * Removes the cues, the environment variables and the default branch flag.
 *
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table cues;
    drop table project_environment;
    alter table projects drop column default_branch_auto;
  `.execute(db);
}
