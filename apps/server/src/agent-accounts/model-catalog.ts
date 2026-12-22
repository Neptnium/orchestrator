import {
  type AgentAccountHolder,
  type AgentModel,
  MAX_AGENT_MODELS,
  TERMINAL_SESSION_STATUSES,
} from '@app/protocol';
import { ConflictException } from '@nestjs/common';
import { type RawBuilder, sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';
import type { AgentAccountRow } from '../db/schema.js';
import { sessionVisibility } from '../organizations/resource-membership.js';

/** Session states in which an account is already starting or carrying out agent work. */
export const BUSY_CATALOG_SESSION_STATUSES = [
  'provisioning',
  'running',
  'waiting_permission',
] as const;

/**
 * Sandbox states in which a container that mounts an account's credential
 * volume runs, or is not known to be gone yet; with `orAboutToStart`, also
 * those in which one is about to be created.
 *
 * @remarks
 * What the sandbox lifecycle writes (`SandboxesService`):
 *
 * - `starting`, `running`, `idle_stopping`: a container is alive.
 * - `stopping`: its stop or removal failed and is tried again.
 * - `sleeping` with a `provider_ref`: suspended by a server that was
 *   shutting down, which still owns the stop of the container. A sandbox
 *   suspended in the ordinary way has its container stopped and removed, and
 *   no `provider_ref`.
 * - `provisioning` with a `provider_ref`: a container of an earlier life of
 *   the sandbox that the provisioning job has not removed yet.
 * - `failed` and `wake_failed` with `cleanup_pending`: the container is not
 *   removed yet.
 *
 * About to start: `provisioning` and `waking`. Such a sandbox has no
 * container; its provisioning job creates one, after it checked that no
 * model probe holds the account (`accountHomeReservedForProbe`), and waits
 * otherwise. So it keeps a new probe from being reserved, and does not stop
 * a probe that is already running: it is the one that waits.
 *
 * Everything else holds nothing: `stopped` (stopped and removed before the
 * row says so), `crashed` (the container exited or disappeared), a failure
 * that was cleaned up, and a suspended sandbox. These rows may keep their
 * `provider_ref`, which is why it is not the test.
 *
 * @param sandbox - Alias of the `sandboxes` table in the query.
 * @param orAboutToStart - Also count the states in which a container is about to be created.
 * @returns The SQL predicate.
 */
export function mountsAccountHome(
  sandbox = 'sandboxes',
  orAboutToStart = false,
): RawBuilder<boolean> {
  const column = (name: string) => sql.ref(`${sandbox}.${name}`);
  const alive = sql<boolean>`
    ${column('status')} in ('starting', 'running', 'idle_stopping', 'stopping')
    or (${column('status')} in ('sleeping', 'provisioning') and ${column('provider_ref')} is not null)
    or (${column('status')} in ('failed', 'wake_failed') and ${column('cleanup_pending')})`;
  return orAboutToStart
    ? sql<boolean>`(${alive} or ${column('status')} in ('provisioning', 'waking'))`
    : sql<boolean>`(${alive})`;
}

/**
 * Checks whether a container may still have the account home mounted
 * ({@link mountsAccountHome}): what a model probe checks before it starts
 * its CLI on the volume.
 * @param db - Connection or transaction.
 * @param accountId - CLI sign-in account.
 * @returns Whether a CLI of a session may run on the volume now.
 */
export async function accountHasMountedHome(db: DbOrTx, accountId: string): Promise<boolean> {
  const sandbox = await db
    .selectFrom('sandboxes')
    .select('id')
    .where('agent_home_account_id', '=', accountId)
    .where(mountsAccountHome())
    .executeTakeFirst();
  return sandbox !== undefined;
}

/**
 * Finds what holds an account, so that its models cannot be refreshed now
 * (`AGENT_ACCOUNT_HOLDER_KINDS`).
 *
 * @remarks
 * In this order: a session of the account at work; for a CLI sign-in, a
 * container that may still mount its credential volume, or is about to
 * ({@link mountsAccountHome}); a sign-in or an earlier refresh whose
 * container is not removed yet. The session is named only to a viewer who
 * can read it.
 *
 * @param db - Connection or transaction.
 * @param account - The account.
 * @param viewerId - The user the answer is for; null names no session.
 * @returns The holder, or null when nothing holds the account.
 */
export async function accountHolder(
  db: DbOrTx,
  account: Pick<AgentAccountRow, 'id' | 'kind'>,
  viewerId: string | null,
): Promise<AgentAccountHolder | null> {
  const named = async (
    kind: 'running_session' | 'open_session',
    sessionId: string,
  ): Promise<AgentAccountHolder> => {
    const readable =
      viewerId === null
        ? undefined
        : await db
            .selectFrom('sessions')
            .select(['sessions.id', 'sessions.name'])
            .where('sessions.id', '=', sessionId)
            .where(sessionVisibility(viewerId))
            .executeTakeFirst();
    return { kind, sessionId: readable?.id ?? null, name: readable?.name ?? null };
  };
  const running = await db
    .selectFrom('sessions')
    .select('id')
    .where('agent_account_id', '=', account.id)
    .where('status', 'in', BUSY_CATALOG_SESSION_STATUSES)
    .orderBy('created_at')
    .executeTakeFirst();
  if (running !== undefined) return named('running_session', running.id);
  if (account.kind === 'cli_login') {
    const sandbox = await db
      .selectFrom('sandboxes')
      .select(['id', 'status'])
      .where('agent_home_account_id', '=', account.id)
      .where(mountsAccountHome('sandboxes', true))
      .orderBy('created_at')
      .executeTakeFirst();
    if (sandbox !== undefined) {
      const open = (OPEN_SANDBOX_STATUSES as readonly string[]).includes(sandbox.status)
        ? await db
            .selectFrom('sessions')
            .select('id')
            .where('sandbox_id', '=', sandbox.id)
            .where('status', 'not in', TERMINAL_SESSION_STATUSES)
            .orderBy('created_at')
            .executeTakeFirst()
        : undefined;
      return open === undefined
        ? { kind: 'sandbox_stopping', sessionId: null, name: null }
        : named('open_session', open.id);
    }
  }
  const login = await db
    .selectFrom('agent_logins')
    .select('model_probe')
    .where('account_id', '=', account.id)
    .where('cleaned_at', 'is', null)
    .orderBy('model_probe')
    .executeTakeFirst();
  if (login === undefined) return null;
  return { kind: login.model_probe ? 'model_refresh' : 'sign_in', sessionId: null, name: null };
}

/** Sandbox states of {@link mountsAccountHome} in which a session may still be open on it. */
const OPEN_SANDBOX_STATUSES = [
  'provisioning',
  'starting',
  'running',
  'idle_stopping',
  'waking',
] as const;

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
 *
 * @remarks
 * What the stored list knew of a model's agent options is kept where the new
 * list does not say (`supportedOptions`, field by field; a field the new
 * list names wins). A running session names the fast mode and Ultracode of
 * the models it selected only, and a probe of those it could select: neither
 * may erase what the other read, or the picker of a new session would lose
 * options each time a session reports.
 *
 * @param db - Connection or transaction.
 * @param accountId - Account whose agent reported the models.
 * @param models - Validated models from the CLI or provider.
 * @param complete - True for the whole list of an account probe or sign-in. False
 * retains the secondary rows (`featured: false`) of the stored catalog that the
 * new list omits: a session report, whose local picker has none, and a probe or
 * sign-in that could not ask for them.
 * @param refresh - What the list says of the account's last refresh. `dated`: a
 * probe or a sign-in produced it now. `kept`: nothing (a session report). `due`:
 * the list of a sign-in that did not ask for the secondary rows, so the next
 * periodic pass probes the account. By default `dated` for a complete list,
 * else `kept`.
 */
export async function storeAccountCatalog(
  db: DbOrTx,
  accountId: string,
  models: readonly AgentModel[],
  complete = true,
  refresh: 'dated' | 'kept' | 'due' = complete ? 'dated' : 'kept',
): Promise<void> {
  await sql`
    insert into agent_account_model_catalogs as catalog (account_id, models, fetched_at, probed_at)
    select id, ${JSON.stringify(models)}::jsonb, now(), case when ${refresh === 'dated'} then now() end
    from agent_accounts where id = ${accountId} and not removing
    on conflict (account_id) do update set
      models = coalesce((
        select jsonb_agg(
          case when previous.options is null then current.model
          else current.model || jsonb_build_object(
            'supportedOptions',
            previous.options || coalesce(current.model->'supportedOptions', '{}'::jsonb)
          ) end
          order by current.position
        )
        from jsonb_array_elements(excluded.models) with ordinality as current(model, position)
        left join lateral (
          select old->'supportedOptions' as options
          from jsonb_array_elements(catalog.models) as old
          where old->>'id' = current.model->>'id'
            and jsonb_typeof(old->'supportedOptions') = 'object'
          limit 1
        ) previous on true
      ), '[]'::jsonb) || case when ${complete} then '[]'::jsonb else coalesce((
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
      probed_at = case when ${refresh === 'due'} then null
        else coalesce(excluded.probed_at, catalog.probed_at) end,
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
