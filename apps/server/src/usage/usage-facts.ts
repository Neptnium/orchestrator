import { AgentModelSchema } from '@app/protocol';
import { sql } from 'kysely';
import { z } from 'zod';
import type { DbOrTx } from '../db/database.js';

/** Length of a `usage_facts` bucket in seconds; 15 minutes divide every real time zone offset. */
export const USAGE_FACT_BUCKET_SECONDS = 900;

/** Usage to add to the current bucket of `usage_facts`. */
export interface UsageFact {
  /** `turn` for completed turns, `request` for gateway requests: they never share a row. */
  source: 'turn' | 'request';
  organizationId: string;
  projectId: string | null;
  userId: string;
  sessionId: string | null;
  /** Agent account billed, or null for the server's environment. */
  accountId: string | null;
  driver: string | null;
  model: string | null;
  /** Input counted by budgets (Anthropic cache reads and writes included). */
  inputTokens: bigint;
  outputTokens: bigint;
  /** Share of the input read from the cache. */
  cacheReadTokens: bigint;
  /** Share of the input written to the cache. */
  cacheWriteTokens: bigint;
  turns: number;
  requests: number;
}

/**
 * Adds usage to the bucket of the current time in `usage_facts`.
 *
 * @remarks
 * A turn of a session that runs the driver's default model carries no model:
 * the fact takes the default of the model catalog the runner last reported
 * (the billed account's, else the owner's for that driver), so the Models
 * breakdown names it.
 *
 * Call it in the transaction that records the source. Turn rows are written
 * under the session's row lock and request rows only by the gateway, before
 * `addBudgetUsage` takes the organization's budget lock: a transaction that
 * holds the budget lock never waits for a request row, so the writers cannot
 * deadlock.
 *
 * @param db - Transaction recording the source.
 * @param fact - Dimensions and counters.
 */
export async function addUsageFact(db: DbOrTx, fact: UsageFact): Promise<void> {
  const model = fact.model ?? (fact.source === 'turn' ? await defaultModel(db, fact) : null);
  await sql`
    insert into usage_facts as f (bucket, source, organization_id, project_id, user_id, session_id,
      account_id, driver, model, input_tokens, output_tokens, cache_read_tokens,
      cache_write_tokens, turns, requests, last_at)
    values (
      to_timestamp(floor(extract(epoch from clock_timestamp()) / ${USAGE_FACT_BUCKET_SECONDS})
        * ${USAGE_FACT_BUCKET_SECONDS}),
      ${fact.source}, ${fact.organizationId}, ${fact.projectId}, ${fact.userId}, ${fact.sessionId},
      ${fact.accountId}, ${fact.driver}, ${model === null ? null : model.slice(0, 200)},
      ${String(fact.inputTokens)}::numeric, ${String(fact.outputTokens)}::numeric,
      ${String(fact.cacheReadTokens)}::numeric, ${String(fact.cacheWriteTokens)}::numeric,
      ${fact.turns}, ${fact.requests}, clock_timestamp()
    )
    on conflict on constraint usage_facts_key do update set
      input_tokens = f.input_tokens + excluded.input_tokens,
      output_tokens = f.output_tokens + excluded.output_tokens,
      cache_read_tokens = f.cache_read_tokens + excluded.cache_read_tokens,
      cache_write_tokens = f.cache_write_tokens + excluded.cache_write_tokens,
      turns = f.turns + excluded.turns,
      requests = f.requests + excluded.requests,
      last_at = greatest(f.last_at, excluded.last_at)
  `.execute(db);
}

/**
 * Reads the driver's default model from the catalog the runner last reported.
 * @param db - Transaction recording the turn.
 * @param fact - The turn's account, owner and driver.
 * @returns The default model's id, or null when no catalog names one.
 */
async function defaultModel(db: DbOrTx, fact: UsageFact): Promise<string | null> {
  if (fact.driver === null) return null;
  const catalog =
    fact.accountId === null
      ? await db
          .selectFrom('driver_model_catalogs')
          .select('models')
          .where('user_id', '=', fact.userId)
          .where('driver', '=', fact.driver)
          .executeTakeFirst()
      : await db
          .selectFrom('agent_account_model_catalogs')
          .select('models')
          .where('account_id', '=', fact.accountId)
          .executeTakeFirst();
  const models = z.array(AgentModelSchema).safeParse(catalog?.models).data ?? [];
  return models.find(({ isDefault }) => isDefault)?.id ?? null;
}
