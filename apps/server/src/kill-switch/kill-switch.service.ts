import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type {
  EngageKillSwitchRequestSchema,
  KillSwitchImpact,
  KillSwitchState,
  Me,
  NotificationSubject,
  SandboxStatus,
  SessionStatus,
} from '@app/protocol';
import { type Selectable, sql } from 'kysely';
import type { z } from 'zod';
import { type AuditOrigin, userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { OrganizationKillSwitchesTable } from '../db/schema.js';
import { type JsonLogger, LOGGER } from '../common/logger.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { CommandsService } from '../sessions/commands.service.js';

/** How often the sweep rereads Postgres for engaged switches with work left to stop. */
export const KILL_SWITCH_SWEEP_MS = 5_000;

/**
 * How long a sandbox whose turn was interrupted may keep running before it is
 * suspended anyway. The interruption lets the agent record a clean end of turn.
 */
export const KILL_SWITCH_GRACE_MS = 15_000;

/** How many sandboxes the sweeps suspend at a time, across organizations. */
export const KILL_SWITCH_SUSPEND_CONCURRENCY = 4;

/**
 * Wake refusal reason of the sandboxes held at lift: they wait for someone
 * to resume them instead of waking for work queued while agents were stopped.
 */
export const KILL_SWITCH_LIFTED_REASON =
  'Agents were stopped by the kill switch. Open or prompt the session to resume.';

/** How long after an interruption request the sweep sends another one to a turn still running. */
const CANCEL_RETRY_SECONDS = 30;

/** Session statuses of a running turn. */
const RUNNING_TURN: readonly SessionStatus[] = ['running', 'waiting_permission'];

/** Sandbox statuses the sweep suspends. */
const SUSPENDABLE: readonly SandboxStatus[] = ['starting', 'running', 'idle_stopping'];

/** Sandbox statuses with compute, or about to have it: the switch is settled once none is left. */
const LIVE: readonly SandboxStatus[] = [...SUSPENDABLE, 'provisioning', 'waking'];

type KillSwitchRow = Selectable<OrganizationKillSwitchesTable>;

/**
 * Display name recorded for an action, kept if the account is deleted.
 * @param user - Acting account.
 * @returns Its display name, or its email.
 */
function actorName(user: Pick<Me, 'email' | 'displayName'>): string {
  return user.displayName ?? user.email;
}

/**
 * The organization kill switch: engaging it interrupts every running turn,
 * suspends every live sandbox and refuses new turns, sessions, automation
 * runs and wakes until an admin lifts it (see `kill-switch-admission.ts`).
 *
 * @remarks
 * Postgres holds the state. A sweep on boot and every
 * {@link KILL_SWITCH_SWEEP_MS} finishes the stopping work of every engaged
 * switch, so a server restart in the middle loses nothing and work that
 * slipped through admission before the switch committed is stopped too.
 * Lifting it restarts nothing: queued prompts wait in their queues, and a
 * sandbox wakes when someone opens or prompts its session.
 */
@Injectable()
export class KillSwitchService {
  private readonly logger: JsonLogger;
  private interval: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private again = false;
  private closed = false;
  /** Suspensions in flight, by sandbox; at most {@link KILL_SWITCH_SUSPEND_CONCURRENCY}. */
  private readonly suspending = new Map<string, Promise<void>>();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('kill-switch');
  }

  /** Starts the sweep: once now (the boot sweep), then on a fixed cadence. */
  onApplicationBootstrap(): void {
    this.closed = false;
    clearInterval(this.interval);
    this.interval = setInterval(() => {
      this.schedule();
    }, KILL_SWITCH_SWEEP_MS);
    this.interval.unref();
    this.schedule();
  }

  /** Stops the sweep and waits for its current pass. */
  async onModuleDestroy(): Promise<void> {
    this.closed = true;
    clearInterval(this.interval);
    await this.running;
    await Promise.all(this.suspending.values());
  }

  /**
   * Waits until no pass runs and no suspension is in flight, including the
   * passes and suspensions those lead to. Public for tests.
   */
  async drain(): Promise<void> {
    while (this.running !== undefined || this.suspending.size > 0) {
      await Promise.all([this.running, ...this.suspending.values()]);
    }
  }

  /**
   * Reads an organization's kill switch.
   * @param organizationId - Organization.
   * @returns Its state; never engaged when no admin ever engaged it.
   */
  async state(organizationId: string): Promise<KillSwitchState> {
    const row = await this.db
      .selectFrom('organization_kill_switches')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    return toState(organizationId, row);
  }

  /**
   * Counts what engaging the kill switch would stop now.
   * @param organizationId - Organization.
   * @param db - Connection or transaction.
   * @returns Running turns, live sandboxes and active automations.
   */
  async impact(organizationId: string, db: DbOrTx = this.db): Promise<KillSwitchImpact> {
    const [turns, sandboxes, automations] = await Promise.all([
      // A turn whose sandbox was suspended is no longer running anything:
      // the runner reports how it ended when the sandbox wakes.
      db
        .selectFrom('sessions')
        .innerJoin('projects', 'projects.id', 'sessions.project_id')
        .innerJoin('sandboxes', 'sandboxes.id', 'sessions.sandbox_id')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('projects.organization_id', '=', organizationId)
        .where('sessions.status', 'in', RUNNING_TURN)
        .where('sandboxes.status', 'in', SUSPENDABLE)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('sandboxes')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('organization_id', '=', organizationId)
        // Compute may still run while a stop or a cleanup is unfinished: a
        // suspension whose provider stop is pending, a user's stop whose
        // provider call failed, a failed start or wake awaiting cleanup.
        .where((eb) =>
          eb.or([
            eb('status', 'in', LIVE),
            eb('status', '=', 'stopping'),
            eb('cleanup_pending', '=', true),
            eb.and([eb('status', '=', 'sleeping'), eb('provider_ref', 'is not', null)]),
          ]),
        )
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('automations')
        .innerJoin('projects', 'projects.id', 'automations.project_id')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('projects.organization_id', '=', organizationId)
        .where('projects.archived_at', 'is', null)
        .where('automations.enabled', '=', true)
        .where((eb) =>
          eb.or([
            eb('automations.cron', 'is not', null),
            eb('automations.event_trigger', 'is not', null),
          ]),
        )
        .executeTakeFirstOrThrow(),
    ]);
    return {
      runningTurns: Number(turns.count),
      liveSandboxes: Number(sandboxes.count),
      activeAutomations: Number(automations.count),
    };
  }

  /**
   * Engages the kill switch in one audited transaction, then starts stopping
   * work. Idempotent: engaging an engaged switch changes nothing.
   *
   * @param user - Admin engaging it (the route requires `members.manage`).
   * @param organizationId - Organization.
   * @param input - Typed organization name and optional reason.
   * @param origin - Where the request came from, for the audit log.
   * @returns The state after the change.
   * @throws NotFoundException when the organization does not exist.
   * @throws HttpException 400 `confirmation_mismatch` when the typed name differs.
   */
  async engage(
    user: Me,
    organizationId: string,
    input: z.output<typeof EngageKillSwitchRequestSchema>,
    origin: AuditOrigin | null,
  ): Promise<KillSwitchState> {
    const notified = await this.db.transaction().execute(async (tx) => {
      const organization = await this.lockOrganization(tx, organizationId);
      if (input.confirmName.trim() !== organization.name.trim()) {
        throw apiError(400, 'The organization name does not match', {
          code: 'confirmation_mismatch',
        });
      }
      const current = await tx
        .selectFrom('organization_kill_switches')
        .select('lifted_at')
        .where('organization_id', '=', organizationId)
        .executeTakeFirst();
      if (current !== undefined && current.lifted_at === null) return undefined;
      const impact = await this.impact(organizationId, tx);
      const values = {
        // Millisecond precision: the sweep matches the engagement by this value as a JS Date.
        engaged_at: sql<Date>`date_trunc('milliseconds', statement_timestamp())`,
        engaged_by: user.id,
        engaged_by_name: actorName(user),
        reason: input.reason,
        lifted_at: null,
        lifted_by: null,
        lifted_by_name: null,
        settled_at: null,
      };
      const { engaged_at: engagedAt } = await tx
        .insertInto('organization_kill_switches')
        .values({ organization_id: organizationId, ...values })
        .onConflict((conflict) => conflict.column('organization_id').doUpdateSet(values))
        .returning('engaged_at')
        .executeTakeFirstOrThrow();
      await this.audit.recordIn(tx, {
        action: 'organization.kill_switch.engage',
        actor: userActor(user),
        target: { kind: 'organization', id: organizationId },
        organizationId,
        outcome: 'success',
        origin,
        metadata: { ...impact, reasonGiven: input.reason !== null },
      });
      return this.notifyAdmins(tx, user, organization, `engaged:${engagedAt.toISOString()}`, {
        type: 'kill_switch',
        change: 'engaged',
        actor: actorName(user),
        reason: input.reason,
      });
    });
    if (notified !== undefined) {
      for (const userId of notified) this.notifications.signal(userId);
      this.schedule();
    }
    return this.state(organizationId);
  }

  /**
   * Lifts the kill switch in one audited transaction. New turns, sessions,
   * automation runs and wakes are admitted again; nothing restarts by itself.
   * Idempotent: lifting a switch that is not engaged changes nothing.
   *
   * @param user - Admin lifting it (the route requires `members.manage`).
   * @param organizationId - Organization.
   * @param origin - Where the request came from, for the audit log.
   * @returns The state after the change.
   * @throws NotFoundException when the organization does not exist.
   */
  async lift(
    user: Me,
    organizationId: string,
    origin: AuditOrigin | null,
  ): Promise<KillSwitchState> {
    const lift = await this.db.transaction().execute(async (tx) => {
      const organization = await this.lockOrganization(tx, organizationId);
      const engaged = await tx
        .selectFrom('organization_kill_switches')
        .select('engaged_at')
        .where('organization_id', '=', organizationId)
        .where('lifted_at', 'is', null)
        .executeTakeFirst();
      if (engaged === undefined) return { notified: [], held: [] };
      // Sandboxes locked before the switch row: an in-flight suspension
      // locks its sandbox, then reads the switch row (see `stillEngaged`).
      const held = await this.holdSuspended(tx, organizationId, engaged.engaged_at);
      const lifted = await tx
        .updateTable('organization_kill_switches')
        .set({
          lifted_at: sql<Date>`statement_timestamp()`,
          lifted_by: user.id,
          lifted_by_name: actorName(user),
        })
        .where('organization_id', '=', organizationId)
        .where('lifted_at', 'is', null)
        .returning(['engaged_at', 'lifted_at'])
        .executeTakeFirst();
      if (lifted === undefined) return { notified: [], held: [] };
      await this.audit.recordIn(tx, {
        action: 'organization.kill_switch.lift',
        actor: userActor(user),
        target: { kind: 'organization', id: organizationId },
        organizationId,
        outcome: 'success',
        origin,
        metadata: {
          engagedSeconds: Math.max(
            0,
            Math.round(((lifted.lifted_at?.getTime() ?? 0) - lifted.engaged_at.getTime()) / 1000),
          ),
          heldSandboxes: held.length,
        },
      });
      const notified = await this.notifyAdmins(
        tx,
        user,
        organization,
        `lifted:${lifted.lifted_at?.toISOString() ?? ''}`,
        { type: 'kill_switch', change: 'lifted', actor: actorName(user), reason: null },
      );
      return { notified, held };
    });
    for (const userId of lift.notified) this.notifications.signal(userId);
    for (const sandboxId of lift.held) await this.sandboxes.notifySessions(sandboxId);
    return this.state(organizationId);
  }

  /**
   * One pass over every engaged switch: interrupts running turns, starts
   * suspending live sandboxes (without waiting: see {@link drain}) and records
   * whether work is left. Public for tests.
   *
   * @param now - Current time, for the suspension grace period.
   */
  async sweep(now = new Date()): Promise<void> {
    const engaged = await this.db
      .selectFrom('organization_kill_switches')
      .selectAll()
      .where('lifted_at', 'is', null)
      .execute();
    for (const killSwitch of engaged) {
      try {
        await this.sweepOrganization(killSwitch, now);
      } catch (error) {
        this.logger.warn('kill switch sweep failed', {
          organizationId: killSwitch.organization_id,
          error: String(error),
        });
      }
    }
  }

  private schedule(): void {
    if (this.closed) return;
    if (this.running !== undefined) {
      this.again = true;
      return;
    }
    this.running = this.sweep()
      .catch((error: unknown) => {
        this.logger.warn('kill switch sweep failed', { error: String(error) });
      })
      .finally(() => {
        this.running = undefined;
        if (this.again) {
          this.again = false;
          this.schedule();
        }
      });
  }

  /**
   * Notifies the organization's owners and admins, except the admin who acted,
   * in the caller's transaction.
   * @param tx - Transaction of the change.
   * @param user - Admin who engaged or lifted the switch.
   * @param organization - Organization and its name (the notification's context).
   * @param occurrence - Identifies this engagement or lift, for deduplication.
   * @param subject - The notification.
   * @returns The recipients to signal after commit.
   */
  private async notifyAdmins(
    tx: Tx,
    user: Me,
    organization: { id: string; name: string },
    occurrence: string,
    subject: Extract<NotificationSubject, { type: 'kill_switch' }>,
  ): Promise<string[]> {
    const admins = await tx
      .selectFrom('organization_members')
      .innerJoin('users', 'users.id', 'organization_members.user_id')
      .select('users.id')
      .where('organization_members.organization_id', '=', organization.id)
      .where('organization_members.role', 'in', ['owner', 'admin'])
      .where('users.disabled_at', 'is', null)
      .where('users.id', '<>', user.id)
      .execute();
    const notified: string[] = [];
    for (const { id } of admins) {
      const inserted = await this.notifications.raiseBudget(tx, {
        userId: id,
        projectId: null,
        label: organization.name,
        dedupeKey: `kill-switch:${organization.id}:${occurrence}`,
        subject,
      });
      if (inserted) notified.push(id);
    }
    return notified;
  }

  /**
   * Starts suspensions in the free slots without waiting for them: a slow
   * provider stop holds only its own slot, and each one that ends starts a
   * new pass, so a sandbox that became eligible meanwhile takes the slot.
   * @param killSwitch - The engagement the suspensions act for.
   * @param sandboxes - Eligible sandboxes and the generation read with them.
   */
  private dispatchSuspensions(
    killSwitch: KillSwitchRow,
    sandboxes: readonly { id: string; generation: number }[],
  ): void {
    for (const { id, generation } of sandboxes) {
      if (this.suspending.size >= KILL_SWITCH_SUSPEND_CONCURRENCY) return;
      if (this.suspending.has(id)) continue;
      const task = this.sandboxes
        .suspend(id, generation, AbortSignal.timeout(30_000), (tx) =>
          this.stillEngaged(tx, killSwitch),
        )
        .then(
          () => undefined,
          (error: unknown) => {
            this.logger.warn('kill switch could not suspend a sandbox', {
              organizationId: killSwitch.organization_id,
              sandboxId: id,
              error: String(error),
            });
          },
        )
        .finally(() => {
          this.suspending.delete(id);
          this.schedule();
        });
      this.suspending.set(id, task);
    }
  }

  /**
   * Whether the engagement a sweep acts for is still on, read with a share
   * lock so a lift waits for the action that checked it to commit.
   * @param tx - Transaction of the action (a cancel, a suspension).
   * @param killSwitch - The engagement the sweep read.
   * @returns True while it is neither lifted nor replaced.
   */
  private async stillEngaged(tx: Tx, killSwitch: KillSwitchRow): Promise<boolean> {
    const row = await tx
      .selectFrom('organization_kill_switches')
      .select('organization_id')
      .where('organization_id', '=', killSwitch.organization_id)
      .where('lifted_at', 'is', null)
      .where('engaged_at', '=', killSwitch.engaged_at)
      .forShare()
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Holds, at lift, the suspended sandboxes that would otherwise wake for
   * work queued or activity seen while agents were stopped: they become
   * `wake_failed`, whose wake needs a command or an access newer than the
   * lift. A sandbox whose provider stop is still running stays `sleeping`
   * (the stop must finish) with a wake hold: the `apply_kill_switch_wake_hold`
   * trigger applies the same cutoff in the update that ends the stop.
   * @param tx - The lift transaction, holding the organization lock.
   * @param organizationId - Organization.
   * @param engagedAt - When the switch was engaged.
   * @returns The sandboxes made `wake_failed` now (signal their sessions after commit).
   */
  private async holdSuspended(tx: Tx, organizationId: string, engagedAt: Date): Promise<string[]> {
    // Lock first: a stop that ends meanwhile waits, then sees the hold.
    const suspended = await tx
      .selectFrom('sandboxes')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('status', 'in', ['sleeping', 'wake_failed'])
      .orderBy('id')
      .forNoKeyUpdate()
      .execute();
    const ids = suspended.map(({ id }) => id);
    if (ids.length === 0) return [];
    const held = await tx
      .updateTable('sandboxes')
      .set({
        status: 'wake_failed',
        status_reason: KILL_SWITCH_LIFTED_REASON,
        updated_at: sql<Date>`clock_timestamp()`,
      })
      .where('id', 'in', ids)
      .where((eb) =>
        eb.or([
          eb('status', '=', 'wake_failed'),
          eb.and([eb('status', '=', 'sleeping'), eb('provider_ref', 'is', null)]),
        ]),
      )
      .where((eb) =>
        eb.or([
          eb.exists(
            eb
              .selectFrom('runner_commands')
              .select('runner_commands.id')
              .whereRef('runner_commands.sandbox_id', '=', 'sandboxes.id')
              .where('runner_commands.status', '=', 'pending')
              .where('runner_commands.kind', 'not in', ['sandbox.sleep', 'session.transfer']),
          ),
          eb(
            'idle_activity_at',
            '>',
            sql<Date>`least(sandboxes.updated_at, ${engagedAt}::timestamptz)`,
          ),
        ]),
      )
      .returning('id')
      .execute();
    await tx
      .insertInto('kill_switch_wake_holds')
      .columns(['sandbox_id', 'generation', 'cutoff'])
      .expression((eb) =>
        eb
          .selectFrom('sandboxes')
          .select(['id', 'generation', sql<Date>`clock_timestamp()`.as('cutoff')])
          .where('id', 'in', ids)
          .where('status', '=', 'sleeping')
          .where('provider_ref', 'is not', null),
      )
      .onConflict((conflict) =>
        conflict.column('sandbox_id').doUpdateSet((eb) => ({
          generation: eb.ref('excluded.generation'),
          cutoff: eb.ref('excluded.cutoff'),
        })),
      )
      .execute();
    return held.map(({ id }) => id);
  }

  private async lockOrganization(tx: Tx, organizationId: string) {
    const organization = await tx
      .selectFrom('organizations')
      .select(['id', 'name'])
      .where('id', '=', organizationId)
      // Not FOR UPDATE: rows referencing the organization (an attachment) only take KEY SHARE.
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (organization === undefined) throw new NotFoundException('Organization not found');
    return organization;
  }

  private async sweepOrganization(killSwitch: KillSwitchRow, now: Date): Promise<void> {
    const organizationId = killSwitch.organization_id;
    const running = await this.db
      .selectFrom('sessions')
      .innerJoin('projects', 'projects.id', 'sessions.project_id')
      .innerJoin('sandboxes', 'sandboxes.id', 'sessions.sandbox_id')
      .select(['sessions.id', 'sessions.sandbox_id'])
      .where('projects.organization_id', '=', organizationId)
      .where('sessions.status', 'in', RUNNING_TURN)
      // A pending cancel would ask a suspended sandbox to wake.
      .where('sandboxes.status', 'in', SUSPENDABLE)
      .execute();
    for (const session of running) {
      if (session.sandbox_id === null) continue;
      if (await this.interrupt(killSwitch, session.id, session.sandbox_id)) {
        this.commands.notify(session.sandbox_id);
      }
    }

    const graceOver = now.getTime() - killSwitch.engaged_at.getTime() >= KILL_SWITCH_GRACE_MS;
    const live = await this.db
      .selectFrom('sandboxes')
      .select(['id', 'generation'])
      .where('organization_id', '=', organizationId)
      .where('status', 'in', SUSPENDABLE)
      .$if(!graceOver, (qb) =>
        // Before the grace period ends, leave an interrupted turn time to end cleanly.
        qb.where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('sessions')
                .select('sessions.id')
                .whereRef('sessions.sandbox_id', '=', 'sandboxes.id')
                .where('sessions.status', 'in', RUNNING_TURN),
            ),
          ),
        ),
      )
      .orderBy('id')
      .execute();
    this.dispatchSuspensions(killSwitch, live);

    const left = await this.impact(organizationId);
    const settled = left.runningTurns === 0 && left.liveSandboxes === 0;
    await this.db
      .updateTable('organization_kill_switches')
      .set({
        settled_at: settled ? sql<Date>`coalesce(settled_at, statement_timestamp())` : null,
      })
      .where('organization_id', '=', organizationId)
      .where('lifted_at', 'is', null)
      .where('engaged_at', '=', killSwitch.engaged_at)
      .execute();
  }

  /**
   * Queues the interruption of a running turn, unless one was queued for
   * this engagement less than {@link CANCEL_RETRY_SECONDS} ago.
   * @param killSwitch - The engaged switch.
   * @param sessionId - Session with a running turn.
   * @param sandboxId - Its live sandbox.
   * @returns Whether a command was queued (signal the runner after commit).
   */
  private interrupt(killSwitch: KillSwitchRow, sessionId: string, sandboxId: string) {
    return this.db.transaction().execute(async (tx) => {
      // Match the monitor's sandbox-before-session lock order.
      await tx
        .selectFrom('sandboxes')
        .select('id')
        .where('id', '=', sandboxId)
        .forKeyShare()
        .executeTakeFirst();
      const session = await tx
        .selectFrom('sessions')
        .select(['sandbox_id', 'status'])
        .where('id', '=', sessionId)
        .forUpdate()
        .executeTakeFirst();
      if (session?.sandbox_id !== sandboxId || !RUNNING_TURN.includes(session.status)) {
        return false;
      }
      if (!(await this.stillEngaged(tx, killSwitch))) return false;
      const recent = await tx
        .selectFrom('runner_commands')
        .select('id')
        .where('session_id', '=', sessionId)
        .where('kind', '=', 'session.cancel')
        .where(
          'created_at',
          '>',
          sql<Date>`greatest(${killSwitch.engaged_at}::timestamptz,
            clock_timestamp() - ${CANCEL_RETRY_SECONDS} * interval '1 second')`,
        )
        .executeTakeFirst();
      if (recent !== undefined) return false;
      await this.commands.enqueue(tx, sandboxId, { kind: 'session.cancel', sessionId });
      return true;
    });
  }
}

/**
 * Maps a stored kill switch to its API state.
 * @param organizationId - Organization.
 * @param row - Stored switch, or undefined when it was never engaged.
 * @returns The state.
 */
function toState(organizationId: string, row: KillSwitchRow | undefined): KillSwitchState {
  if (row === undefined) {
    return {
      organizationId,
      engaged: false,
      engagedAt: null,
      engagedBy: null,
      reason: null,
      liftedAt: null,
      liftedBy: null,
      settling: false,
    };
  }
  const engaged = row.lifted_at === null;
  return {
    organizationId,
    engaged,
    engagedAt: row.engaged_at.toISOString(),
    engagedBy: { id: row.engaged_by, name: row.engaged_by_name },
    reason: row.reason,
    liftedAt: row.lifted_at?.toISOString() ?? null,
    liftedBy: row.lifted_by_name === null ? null : { id: row.lifted_by, name: row.lifted_by_name },
    settling: engaged && row.settled_at === null,
  };
}
