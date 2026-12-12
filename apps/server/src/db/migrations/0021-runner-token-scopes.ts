import { type Kysely, sql } from 'kysely';

/**
 * Runner tokens get scopes and a sandbox generation (S8, F10).
 *
 * - `sandboxes.generation` counts the sandbox's lives: provisioning starts
 *   one, and so does its end (stopped, crashed or failed). A token is valid
 *   only for the generation it was issued for.
 * - `runner_tokens` holds one row per issued token: its SHA-256, its
 *   sandbox, that generation and its scopes. Rows of earlier generations
 *   stay until the sandbox is deleted, so a superseded token is told apart
 *   from an unknown one.
 * - Each sandbox's token moves there with every scope, at generation 1. A
 *   sandbox that already ended is at generation 2: its token is superseded.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table sandboxes add column generation integer not null default 0`.execute(db);
  await sql`
    create table runner_tokens (
      token_hash text primary key,
      sandbox_id uuid not null references sandboxes (id) on delete cascade,
      generation integer not null,
      scopes text[] not null,
      created_at timestamptz not null default now()
    )
  `.execute(db);
  await sql`create index runner_tokens_sandbox_idx on runner_tokens (sandbox_id)`.execute(db);
  await sql`
    insert into runner_tokens (token_hash, sandbox_id, generation, scopes)
    select runner_token_hash, id, 1, array['events', 'agent_credential', 'git']
    from sandboxes where runner_token_hash is not null
  `.execute(db);
  await sql`
    update sandboxes
    set generation = case when status in ('stopped', 'crashed', 'failed') then 2 else 1 end
    where runner_token_hash is not null
  `.execute(db);
  await sql`alter table sandboxes drop column runner_token_hash`.execute(db);
}

/**
 * Puts each sandbox's latest token back on its row and drops the scopes and
 * the generations. Tokens of earlier generations are lost.
 *
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table sandboxes add column runner_token_hash text unique`.execute(db);
  await sql`
    update sandboxes sandbox set runner_token_hash = latest.token_hash
    from (
      select distinct on (sandbox_id) sandbox_id, token_hash from runner_tokens
      order by sandbox_id, generation desc, created_at desc
    ) latest
    where latest.sandbox_id = sandbox.id
  `.execute(db);
  await sql`drop table runner_tokens`.execute(db);
  await sql`alter table sandboxes drop column generation`.execute(db);
}
