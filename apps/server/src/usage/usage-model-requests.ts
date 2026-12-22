import type { ModelGatewayApi, ModelGatewayOperation, ModelGatewayOutcome } from '@app/protocol';
import { type ColumnType, type Generated, sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';
import type { Timestamp } from '../db/schema.js';
import { keyOrganization } from '../budgets/budget-accounting.js';
import { addUsageFact } from './usage-facts.js';

/** A `bigint` token count: read as text (exact), written as a number; null when not reported. */
export type TokenCount = ColumnType<string | null, number | null, number | null>;

/**
 * Table `usage_model_requests`: one row per request the model gateway
 * relayed, with the tokens the vendor reported, for budgets.
 *
 * @remarks
 * Counts are the vendor's own: for `anthropic`, `input_tokens` excludes the
 * cached tokens (`cache_read_input_tokens`, `cache_creation_input_tokens`);
 * for `openai`, `input_tokens` includes `cache_read_input_tokens` (its
 * `cached_tokens`) and `output_tokens` includes the reasoning tokens. A
 * `count_tokens` request uses no tokens: its counts are null.
 */
export interface UsageModelRequestsTable {
  id: Generated<string>;
  /** Owner of the session, who owns the API key. */
  user_id: string;
  /** Session whose agent made the request; kept after the session is deleted. */
  session_id: string;
  organization_id: Generated<string | null>;
  /** Agent account whose key was used (`AgentApiKey.accountId`); null for the server's environment. */
  account_id: string | null;
  api: ModelGatewayApi;
  operation: ModelGatewayOperation;
  /** Model the vendor answered with, else the one asked for; null when unknown. */
  model: string | null;
  /** The vendor's HTTP status; null when it never answered. */
  status: number | null;
  outcome: ModelGatewayOutcome;
  input_tokens: TokenCount;
  output_tokens: TokenCount;
  cache_read_input_tokens: TokenCount;
  cache_creation_input_tokens: TokenCount;
  started_at: Timestamp;
  finished_at: Timestamp;
}

/** Tokens of one request, as the vendor reported them; each null when not reported. */
export interface ModelRequestTokens {
  /** Tokens in (see {@link UsageModelRequestsTable} for what each vendor counts). */
  inputTokens: number | null;
  /** Tokens out. */
  outputTokens: number | null;
  /** Tokens in read from the vendor's prompt cache. */
  cacheReadInputTokens: number | null;
  /** Tokens in written to the vendor's prompt cache (Anthropic only). */
  cacheCreationInputTokens: number | null;
}

/** One relayed request, to record. */
export interface ModelRequestRecord extends ModelRequestTokens {
  userId: string;
  sessionId: string;
  accountId: string | null;
  api: ModelGatewayApi;
  operation: ModelGatewayOperation;
  model: string | null;
  status: number | null;
  outcome: ModelGatewayOutcome;
  startedAt: Date;
  finishedAt: Date;
}

/** Longest model name recorded; a longer one is cut. */
const MAX_MODEL_LENGTH = 200;

/**
 * Records one relayed request and adds it to its organization's usage facts
 * (call it before `addBudgetUsage`, see {@link addUsageFact}).
 *
 * @param db - Connection or transaction.
 * @param record - The request and its tokens.
 * @throws Error when the insert fails (for example the user was deleted).
 */
export async function recordModelRequest(db: DbOrTx, record: ModelRequestRecord): Promise<void> {
  await db
    .insertInto('usage_model_requests')
    .values({
      user_id: record.userId,
      session_id: record.sessionId,
      account_id: record.accountId,
      api: record.api,
      operation: record.operation,
      model: record.model === null ? null : record.model.slice(0, MAX_MODEL_LENGTH),
      status: record.status,
      outcome: record.outcome,
      input_tokens: record.inputTokens,
      output_tokens: record.outputTokens,
      cache_read_input_tokens: record.cacheReadInputTokens,
      cache_creation_input_tokens: record.cacheCreationInputTokens,
      started_at: record.startedAt,
      finished_at: record.finishedAt,
    })
    .execute();
  const session = await db
    .selectFrom('sessions as s')
    .leftJoin('projects as p', 'p.id', 's.project_id')
    .select(['p.organization_id as organizationId', 's.project_id as projectId', 's.driver'])
    .where('s.id', '=', record.sessionId)
    .executeTakeFirst();
  if (session === undefined) return;
  // A session without a project organization is counted under the
  // organization key it bills, if any.
  const organizationId = session.organizationId ?? (await keyOrganization(db, record.accountId));
  if (organizationId === null) return;
  const cacheRead = BigInt(record.cacheReadInputTokens ?? 0);
  const cacheWrite = BigInt(record.cacheCreationInputTokens ?? 0);
  await addUsageFact(db, {
    source: 'request',
    organizationId,
    projectId: session.projectId,
    userId: record.userId,
    sessionId: record.sessionId,
    accountId: record.accountId,
    driver: session.driver,
    model: record.model,
    // The same input budgets count: Anthropic reports cached input apart.
    inputTokens:
      BigInt(record.inputTokens ?? 0) + (record.api === 'anthropic' ? cacheRead + cacheWrite : 0n),
    outputTokens: BigInt(record.outputTokens ?? 0),
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    turns: 0,
    requests: 1,
  });
}

/**
 * Deletes usage rows older than the installation's default retention, a
 * batch at a time.
 *
 * @remarks
 * A row whose organization sets its own usage period is left to that period
 * (`DataRetentionWorker`): the default only fills a period left to inherit,
 * so it never deletes a row earlier than the organization's period does.
 *
 * @param db - Connection.
 * @param retentionDays - The installation's default: rows that started
 *   longer ago than this go, unless their organization sets its own period.
 * @param batch - Rows per statement.
 * @returns How many rows were deleted.
 */
export async function pruneModelRequests(
  db: DbOrTx,
  retentionDays: number,
  batch = 10_000,
): Promise<number> {
  let deleted = 0;
  for (;;) {
    const result = await sql`
      delete from usage_model_requests where id in (
        select u.id from usage_model_requests u
        left join organizations o on o.id = u.organization_id
        where u.started_at < now() - make_interval(days => ${retentionDays})
          and o.retention ->> 'usage' is null
        limit ${batch}
      )`.execute(db);
    const count = Number(result.numAffectedRows ?? 0n);
    deleted += count;
    if (count < batch) return deleted;
  }
}
