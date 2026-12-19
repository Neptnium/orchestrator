import { KILL_SWITCH_ERROR_CODE, killSwitchMessage } from '@app/protocol';
import type { HttpException } from '@nestjs/common';
import { sql } from 'kysely';
import { apiError } from '../common/api-error.js';
import type { DbOrTx, Tx } from '../db/database.js';

/** The part of an engaged kill switch that refusals quote. */
export interface EngagedKillSwitch {
  /** Organization whose agents are stopped. */
  organizationId: string;
  /** When it was engaged. */
  engagedAt: Date;
  /** Display name of the admin who engaged it. */
  engagedByName: string;
  /** Reason given, or null. */
  reason: string | null;
}

/**
 * Reads an organization's kill switch if it is engaged.
 *
 * @param db - Connection or the caller's transaction.
 * @param organizationId - Organization, or null for work outside any organization.
 * @returns The engaged switch, or undefined when agents may run.
 */
export async function engagedKillSwitch(
  db: DbOrTx,
  organizationId: string | null,
): Promise<EngagedKillSwitch | undefined> {
  if (organizationId === null) return undefined;
  const row = await db
    .selectFrom('organization_kill_switches')
    .select(['organization_id', 'engaged_at', 'engaged_by_name', 'reason'])
    .where('organization_id', '=', organizationId)
    .where('lifted_at', 'is', null)
    .executeTakeFirst();
  return row === undefined
    ? undefined
    : {
        organizationId: row.organization_id,
        engagedAt: row.engaged_at,
        engagedByName: row.engaged_by_name,
        reason: row.reason,
      };
}

/**
 * Builds the refusal of work refused while a kill switch is on.
 *
 * @param killSwitch - The engaged switch.
 * @param status - 409 for turn admission (the runner keeps the prompt queued
 *   and retries), 429 for session creation and wakes (wakes record it as the
 *   sandbox's `wake_failed` reason).
 * @returns The error, with `code` {@link KILL_SWITCH_ERROR_CODE}.
 */
export function killSwitchRefusal(killSwitch: EngagedKillSwitch, status: 409 | 429): HttpException {
  return apiError(
    status,
    killSwitchMessage(
      killSwitch.engagedByName,
      killSwitch.engagedAt.toISOString(),
      killSwitch.reason,
    ),
    { code: KILL_SWITCH_ERROR_CODE },
  );
}

/**
 * Refuses new agent work in an organization whose kill switch is on: session
 * creation (automation launches and joins of a shared sandbox included) and
 * sandbox wakes. Called from `checkQuotas` for its `create`, `join` and
 * `wake` operations (a transfer only changes ownership).
 *
 * @param db - The caller's transaction.
 * @param organizationId - Organization of the work, or null.
 * @throws HttpException 429 with code {@link KILL_SWITCH_ERROR_CODE} while engaged.
 */
export async function assertAgentsAllowed(
  db: DbOrTx,
  organizationId: string | null,
): Promise<void> {
  const killSwitch = await engagedKillSwitch(db, organizationId);
  if (killSwitch !== undefined) throw killSwitchRefusal(killSwitch, 429);
}

/**
 * Refuses to start a queued turn of a session whose organization's kill
 * switch is on. Called by runner turn admission: the 409 makes the runner
 * keep the prompt queued and ask again, so lifting the switch lets it run.
 *
 * @param db - The caller's transaction.
 * @param sessionId - Session whose prompt would start.
 * @throws HttpException 409 with code {@link KILL_SWITCH_ERROR_CODE} while engaged.
 */
export async function assertTurnAllowed(db: DbOrTx, sessionId: string): Promise<void> {
  const owner = await db
    .selectFrom('sessions')
    .leftJoin('projects', 'projects.id', 'sessions.project_id')
    // A standalone chat belongs to the organization it was started in.
    .select(
      sql<
        string | null
      >`coalesce(projects.organization_id, sessions.agent_account_organization_id)`.as(
        'organization_id',
      ),
    )
    .where('sessions.id', '=', sessionId)
    .executeTakeFirst();
  const killSwitch = await engagedKillSwitch(db, owner?.organization_id ?? null);
  if (killSwitch !== undefined) throw killSwitchRefusal(killSwitch, 409);
}

/**
 * Whether a sandbox's wake is held by a lifted kill switch: it was suspended
 * when the switch was lifted, and no command and no access newer than the
 * lift asks for it since. Work queued while agents were stopped waits for
 * someone to resume the session. Fresh activity releases the hold for good.
 * Called first by `queueWake`, which then wakes as usual.
 *
 * @param tx - The wake transaction, holding the sandbox lock.
 * @param sandboxId - Sandbox about to wake.
 * @returns True to leave it asleep.
 */
export async function wakeHeldByKillSwitch(tx: Tx, sandboxId: string): Promise<boolean> {
  const hold = await tx
    .selectFrom('kill_switch_wake_holds')
    .select('cutoff')
    .where('sandbox_id', '=', sandboxId)
    .executeTakeFirst();
  if (hold === undefined) return false;
  const fresh = await tx
    .selectFrom('sandboxes')
    .select('id')
    .where('id', '=', sandboxId)
    .where((eb) =>
      eb.or([
        eb('idle_activity_at', '>', hold.cutoff),
        eb.exists(
          eb
            .selectFrom('runner_commands')
            .select('runner_commands.id')
            .whereRef('runner_commands.sandbox_id', '=', 'sandboxes.id')
            .where('runner_commands.status', '=', 'pending')
            .where('runner_commands.kind', 'not in', ['sandbox.sleep', 'session.transfer'])
            .where('runner_commands.created_at', '>', hold.cutoff),
        ),
      ]),
    )
    .executeTakeFirst();
  if (fresh === undefined) return true;
  await tx.deleteFrom('kill_switch_wake_holds').where('sandbox_id', '=', sandboxId).execute();
  return false;
}
