import { type Kysely, sql } from 'kysely';

/**
 * Lets Gemini CLI, OpenCode and Aider store API keys and gives each model
 * provider its own default for agents with several providers.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table agent_accounts
      drop constraint agent_accounts_agent_check,
      add column provider text,
      add check (
        (agent in ('claude-code', 'codex') and provider is null)
        or (agent = 'gemini-cli' and kind = 'api_key' and provider is null)
        or (agent in ('opencode', 'aider') and kind = 'api_key'
            and provider is not null and provider in ('anthropic', 'openai'))
      )
  `.execute(db);
  await sql`alter table sessions add column model_gateway_api text check (model_gateway_api in ('anthropic', 'openai'))`.execute(
    db,
  );
  await sql`drop index agent_accounts_one_default`.execute(db);
  await sql`
    create unique index agent_accounts_one_default
      on agent_accounts (user_id, agent, coalesce(provider, '')) where is_default
  `.execute(db);
}
