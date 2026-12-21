import { type AgentModel, MAX_AGENT_MODELS } from '@app/protocol';
import { ConflictException } from '@nestjs/common';
import { sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';

/** Session states in which an account is already starting or carrying out agent work. */
export const BUSY_CATALOG_SESSION_STATUSES = [
  'provisioning',
  'running',
  'waiting_permission',
] as const;

/**
 * Checks if a session is already using an account for agent work.
 * @param db - Connection or transaction.
 * @param accountId - Selected account.
 * @returns Whether to skip a standalone catalog probe.
 */
export async function accountHasRunningSession(db: DbOrTx, accountId: string): Promise<boolean> {
  const running = await db
    .selectFrom('sessions')
    .select('id')
    .where('agent_account_id', '=', accountId)
    .where('status', 'in', BUSY_CATALOG_SESSION_STATUSES)
    .executeTakeFirst();
  return running !== undefined;
}

/**
 * Checks whether a sandbox still has the account home mounted.
 * @param db - Connection or transaction.
 * @param accountId - CLI sign-in account.
 * @returns Whether provisioning a writable probe would overlap a session.
 */
export async function accountHasMountedHome(db: DbOrTx, accountId: string): Promise<boolean> {
  const sandbox = await db
    .selectFrom('sandboxes')
    .select('id')
    .where('agent_home_account_id', '=', accountId)
    .where('provider_ref', 'is not', null)
    .executeTakeFirst();
  return sandbox !== undefined;
}

/**
 * Checks the persisted reservation for a CLI probe's account volume.
 * @param db - Transaction holding at least a shared lock on the account.
 * @param accountId - CLI sign-in account.
 * @returns Whether a probe holds its reservation until cleanup.
 */
export async function accountHomeReservedForProbe(db: DbOrTx, accountId: string): Promise<boolean> {
  const probe = await db
    .selectFrom('agent_logins')
    .select('id')
    .where('account_id', '=', accountId)
    .where('model_probe', '=', true)
    .where('cleaned_at', 'is', null)
    .executeTakeFirst();
  return probe !== undefined;
}

/** Reason shared members cannot start a writable probe for a CLI sign-in. */
export const CLI_CATALOG_MANAGEMENT_REQUIRED =
  'Only the account owner or an organization admin can refresh this sign-in.';

/** A session requested a credential volume while a probe holds its reservation. */
export class CatalogProbeInProgress extends ConflictException {
  constructor() {
    super('This account is refreshing its models. Try again shortly.');
  }
}

const NEW_MODEL_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Stores a successful account catalog and records arrivals relative to the previous list.
 * The conflict update serializes writers and preserves arrival dates for models still present.
 * @param db - Connection or transaction.
 * @param accountId - Account whose agent reported the models.
 * @param models - Validated models from the CLI or provider.
 * @param complete - True for account probes and sign-ins. Session reports retain
 * secondary rows from the account catalog that their local picker omits.
 */
export async function storeAccountCatalog(
  db: DbOrTx,
  accountId: string,
  models: readonly AgentModel[],
  complete = true,
): Promise<void> {
  await sql`
    insert into agent_account_model_catalogs as catalog (account_id, models, fetched_at, probed_at)
    select id, ${JSON.stringify(models)}::jsonb, now(), case when ${complete} then now() end
    from agent_accounts where id = ${accountId} and not removing
    on conflict (account_id) do update set
      models = excluded.models || case when ${complete} then '[]'::jsonb else coalesce((
        select jsonb_agg(other.model order by other.position)
        from (
          select previous.model, previous.position
          from jsonb_array_elements(catalog.models) with ordinality as previous(model, position)
          where previous.model->>'featured' = 'false'
            and not exists (
              select 1 from jsonb_array_elements(excluded.models) as current
              where current->>'id' = previous.model->>'id'
            )
          order by previous.position
          limit greatest(0, ${MAX_AGENT_MODELS} - jsonb_array_length(excluded.models))
        ) other
      ), '[]'::jsonb) end,
      fetched_at = excluded.fetched_at,
      probed_at = coalesce(excluded.probed_at, catalog.probed_at),
      added_models = coalesce((
        select jsonb_object_agg(model->>'id', coalesce(
          catalog.added_models->(model->>'id'), to_jsonb(excluded.fetched_at)
        ))
        from (
          select model from jsonb_array_elements(excluded.models) as model
          union all
          select old from jsonb_array_elements(catalog.models) as old
          where not ${complete} and old->>'featured' = 'false'
            and catalog.added_models ? (old->>'id')
            and not exists (
              select 1 from jsonb_array_elements(excluded.models) as current
              where current->>'id' = old->>'id'
            )
        ) as arrivals(model)
        where catalog.added_models ? (model->>'id') or not exists (
             select 1 from jsonb_array_elements(catalog.models) as old
             where old->>'id' = model->>'id'
           )
      ), '{}'::jsonb)
  `.execute(db);
}

/**
 * Finds arrivals whose New badge is still current.
 * @param added - Arrival dates persisted by the catalog writer.
 * @param now - Current wall clock in milliseconds.
 * @returns Recently added model IDs and the time when each badge expires.
 */
export function newModelExpirations(
  added: Readonly<Record<string, string>>,
  now = Date.now(),
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(added).flatMap(([id, date]) => {
      const expiration = Date.parse(date) + NEW_MODEL_AGE_MS;
      return expiration > now ? [[id, new Date(expiration).toISOString()]] : [];
    }),
  );
}
