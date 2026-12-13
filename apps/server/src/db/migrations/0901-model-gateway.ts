import { type Kysely, sql } from 'kysely';

/**
 * E3: the model gateway (docs/protocol.md, "Model gateway").
 *
 * @remarks
 * - `model_api_keys`: one user's API key for one vendor API (`anthropic`,
 *   `openai`), sealed (`environment-cipher.ts`, purpose `model_api_keys`,
 *   additional data `<user id>\0<api>`), with the id of the key that sealed
 *   it. A session uses the gateway when its owner has a key for its driver's
 *   API.
 * - `model_gateway_tokens`: every gateway token issued, by hash (SHA-256,
 *   hex); the token itself only exists in the agent process's environment.
 *   Bound to one session, one API, one sandbox at one generation and the
 *   address the runner asked from. It holds while its session is live on that
 *   sandbox, the sandbox is at that generation, it is not revoked (a newer
 *   token of the session revokes it) and `expires_at`, pushed back by each
 *   request, has not passed. Deleted with its session, or by the retention
 *   job once it no longer holds.
 * - `usage_model_requests`: one row per request the gateway relayed, with
 *   the tokens in and out the vendor reported (null when it reported none),
 *   for budgets. The session id has no foreign key, so usage outlives a
 *   deleted session, like `usage_reports`; the user's rows go with the user.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table model_api_keys (
      user_id uuid not null references users (id) on delete cascade,
      api text not null check (api in ('anthropic', 'openai')),
      sealed bytea not null,
      key_id text not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      primary key (user_id, api)
    );

    create table model_gateway_tokens (
      token_hash text primary key,
      session_id uuid not null references sessions (id) on delete cascade,
      api text not null check (api in ('anthropic', 'openai')),
      sandbox_id uuid not null references sandboxes (id) on delete cascade,
      generation integer not null,
      peer_address text not null,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      revoked_at timestamptz,
      last_used_at timestamptz
    );
    create index model_gateway_tokens_session_idx on model_gateway_tokens (session_id);
    create index model_gateway_tokens_sandbox_idx on model_gateway_tokens (sandbox_id);

    create table usage_model_requests (
      id bigint generated always as identity primary key,
      user_id uuid not null references users (id) on delete cascade,
      session_id uuid not null,
      api text not null check (api in ('anthropic', 'openai')),
      operation text not null,
      model text,
      status integer,
      outcome text not null check (outcome in ('completed', 'cancelled', 'failed')),
      input_tokens bigint check (input_tokens >= 0),
      output_tokens bigint check (output_tokens >= 0),
      cache_read_input_tokens bigint check (cache_read_input_tokens >= 0),
      cache_creation_input_tokens bigint check (cache_creation_input_tokens >= 0),
      started_at timestamptz not null,
      finished_at timestamptz not null
    );
    create index usage_model_requests_user_idx on usage_model_requests (user_id, started_at);
    create index usage_model_requests_session_idx on usage_model_requests (session_id);
    create index usage_model_requests_started_idx on usage_model_requests (started_at);
  `.execute(db);
}

/**
 * Drops the gateway's tables.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table usage_model_requests;
    drop table model_gateway_tokens;
    drop table model_api_keys;
  `.execute(db);
}
