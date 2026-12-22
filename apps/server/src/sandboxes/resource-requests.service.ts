import { AuditService } from '../audit/audit.service.js';
import {
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  formatSandboxCompute,
  isTerminalSessionStatus,
  ProjectSettingsSchema,
  ResourceRequestTiersSchema,
  RESOURCE_REQUEST_EXPIRY_SECONDS,
  RUNNER_AUTH_HTTP_STATUS,
  type Me,
  type ResourceDecision,
  type ResourceRequest,
  type ResourceRequestInput,
  type ResourceRequestState,
  type ResourceRequestTiers,
  type RunnerResourceStatus,
  type SandboxComputeLimits,
} from '@app/protocol';
import { sql, type Selectable } from 'kysely';
import type { JobWithMetadata } from 'pg-boss';
import {
  SYSTEM_ACTOR,
  userActor,
  type AuditEntry,
  type AuditOrigin,
} from '../audit/audit-record.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { ResourceRequestsTable, SandboxRow } from '../db/schema.js';
import { JobsService, type JobPayloads } from '../jobs/jobs.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { organizationActor } from '../organizations/organization-access.js';
import {
  resolveSandboxTiers,
  sandboxResourcesFor,
  type SandboxTierResolution,
  type SandboxTierSource,
} from '../organizations/policy-checks.js';
import {
  projectReferenceMembership,
  requireSessionWriteAccess,
} from '../organizations/resource-membership.js';
import {
  SANDBOX_PROVIDER,
  SandboxResizeRefused,
  type SandboxProvider,
} from '../sandbox/sandbox-provider.js';
import { sandboxResizeFloor } from '../sandbox/sandbox-resources.js';
import { checkRunnerGrant, type RunnerGrant } from './runner-tokens.js';
import { readSandboxSettings } from './sandbox-settings.js';

type RequestRow = Selectable<ResourceRequestsTable>;
type ResizeJob = JobPayloads['sandbox.resources'];

const OPEN = ['pending', 'applying'] as const;
const RECOVER_AFTER_SECONDS = 300;
const APPLICATION_TIMEOUT_MS = 15 * 60_000;

function applicationDeadline(createdAt: Date): Date {
  return new Date(createdAt.getTime() + APPLICATION_TIMEOUT_MS);
}

/**
 * Reads the persisted CPU and memory of a sandbox.
 * @param sandbox - Sandbox row, or undefined when it no longer exists.
 * @returns The last granted limits, or null until known.
 */
export function grantedComputeLimits(
  sandbox: Pick<SandboxRow, 'resource_cpus' | 'resource_memory_bytes'> | undefined,
): SandboxComputeLimits | null {
  if (sandbox?.resource_cpus == null || sandbox.resource_memory_bytes === null) return null;
  return { cpus: sandbox.resource_cpus, memoryBytes: Number(sandbox.resource_memory_bytes) };
}

function requestView(row: RequestRow): ResourceRequest {
  return {
    id: row.id,
    limits: { cpus: row.cpus, memoryBytes: Number(row.memory_bytes) },
    tiers: row.tiers == null ? null : ResourceRequestTiersSchema.parse(row.tiers),
    reason: row.reason,
    state: row.state,
    message: row.message,
    afterSeq: row.after_seq,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
  };
}

function exceeds(limits: SandboxComputeLimits, ceiling: SandboxComputeLimits): boolean {
  return limits.cpus > ceiling.cpus || limits.memoryBytes > ceiling.memoryBytes;
}

const SOURCE_TEXT: Record<SandboxTierSource, string> = {
  installation: 'the installation ceiling',
  instance: 'set by the instance policy',
  organization: 'set by the organization policy',
  project: 'set by the project settings',
};

function requestTiers({ tiers }: SandboxTierResolution): ResourceRequestTiers {
  return { autoApproveMax: tiers.autoApproveMax, approvalMax: tiers.approvalMax };
}

function limitRefusal(
  limits: SandboxComputeLimits,
  resolution: SandboxTierResolution,
  starting: SandboxComputeLimits,
) {
  const maximum = resolution.tiers.approvalMax;
  if (exceeds(limits, maximum)) {
    const resource = limits.cpus > maximum.cpus ? 'cpus' : 'memoryBytes';
    const source = resolution.sources.approvalMax[resource];
    return {
      decision: 'approval_max',
      message: `The request exceeds the approval maximum of ${formatSandboxCompute(maximum)}, ${SOURCE_TEXT[source]}.`,
    };
  }
  const minimum = sandboxResizeFloor(starting);
  if (limits.cpus < minimum.cpus) {
    return {
      decision: 'below_cpu_floor',
      message: `The request is below the minimum CPU limit of ${String(minimum.cpus)} cores for this sandbox.`,
    };
  }
  if (limits.memoryBytes < minimum.memoryBytes) {
    return {
      decision: 'below_memory_floor',
      message: `The request is below the minimum memory of ${String(minimum.memoryBytes)} bytes for this sandbox.`,
    };
  }
  return null;
}

/**
 * Reads resize cards for a session whose visibility has already been checked.
 * @param db - Connection or transaction.
 * @param sessionId - Session that requested the resizes.
 * @returns Recent requests in timeline order.
 */
export async function listResourceRequests(
  db: DbOrTx,
  sessionId: string,
): Promise<ResourceRequest[]> {
  const rows = await db
    .selectFrom('resource_requests')
    .selectAll()
    .where('session_id', '=', sessionId)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(50)
    .execute();
  return rows.reverse().map(requestView);
}

/**
 * Decides and applies sandbox resize requests, with lifecycle operations and
 * provider calls serialized by the same sandbox row lock on every replica.
 */
@Injectable()
export class ResourceRequestsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
  ) {}

  /** Registers the durable expiry, application and recovery worker. */
  async start(): Promise<void> {
    await this.jobs.work('sandbox.resources', (data, job) => this.work(data, job), 4);
  }

  /**
   * Records an idempotent runner request, queues the job, and alerts the owner if needed.
   * @param grant - Authenticated runner's current grant.
   * @param sessionId - Requesting session.
   * @param input - Desired limits and correlation ID.
   * @param origin - Request audit context.
   * @returns Current limits and the request receipt.
   */
  async submit(
    grant: RunnerGrant,
    sessionId: string,
    input: ResourceRequestInput,
    origin: AuditOrigin,
  ): Promise<RunnerResourceStatus> {
    const result = await this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lockSandbox(tx, grant.sandboxId);
      const limits = grantedComputeLimits(sandbox);
      const session = await this.runnerSession(tx, grant, sessionId, true);
      const existing = await this.find(tx, sessionId, input.id);
      if (existing !== undefined) {
        if (
          existing.sandbox_id !== grant.sandboxId ||
          existing.cpus !== input.cpus ||
          Number(existing.memory_bytes) !== input.memoryBytes ||
          existing.reason !== (input.reason === undefined ? null : secrets.redact(input.reason))
        ) {
          throw new ConflictException('This resource request ID already has a different request.');
        }
        return {
          limits,
          request: requestView(existing),
          changed: false,
        };
      }
      if (
        sandbox?.status !== 'running' ||
        session.status === 'stopping' ||
        isTerminalSessionStatus(session.status)
      ) {
        throw new ConflictException('Resource requests require a running sandbox and session.');
      }
      const open = await tx
        .selectFrom('resource_requests')
        .selectAll()
        .where('sandbox_id', '=', sandbox.id)
        .where('state', 'in', OPEN)
        .executeTakeFirst();
      if (open !== undefined) {
        if (
          open.session_id !== session.id ||
          open.generation !== grant.generation ||
          open.cpus !== input.cpus ||
          Number(open.memory_bytes) !== input.memoryBytes
        ) {
          throw new ConflictException('A resource request is already in progress.');
        }
        return {
          limits,
          request: requestView(open),
          changed: false,
        };
      }
      const recent = await tx
        .selectFrom('resource_requests')
        .select('id')
        .where('session_id', '=', sessionId)
        .where('created_at', '>', sql<Date>`clock_timestamp() - interval '1 minute'`)
        .limit(10)
        .execute();
      if (recent.length === 10)
        throw new HttpException('Too many resource requests. Retry in a minute.', 429);

      const layers = await this.policies.layers(tx, session.organization_id, true);
      const settings =
        session.settings === null ? null : ProjectSettingsSchema.parse(session.settings);
      const installation = await readSandboxSettings(tx, this.config);
      const resolution = resolveSandboxTiers(layers, settings?.sandboxResources, installation);
      const tiers = requestTiers(resolution);
      const starting = sandboxResourcesFor(
        layers,
        settings?.sandboxResources,
        this.config,
        installation,
      );
      const refusal = limitRefusal(input, resolution, starting);
      const alreadyGranted =
        limits?.cpus === input.cpus && limits.memoryBytes === input.memoryBytes;
      let state: ResourceRequestState = 'applying';
      if (refusal !== null) state = 'denied';
      else if (alreadyGranted) state = 'approved';
      else if (exceeds(input, tiers.autoApproveMax)) state = 'pending';
      const row = await tx
        .insertInto('resource_requests')
        .values({
          id: input.id,
          session_id: session.id,
          sandbox_id: sandbox.id,
          generation: grant.generation,
          cpus: input.cpus,
          memory_bytes: input.memoryBytes,
          reason: input.reason === undefined ? null : secrets.redact(input.reason),
          after_seq: session.last_seq,
          expires_at: sql<Date>`clock_timestamp() + make_interval(secs => ${RESOURCE_REQUEST_EXPIRY_SECONDS})`,
          state,
          tiers: JSON.stringify(tiers),
          message:
            refusal?.message ??
            (alreadyGranted ? 'The requested limits are already granted.' : null),
        })
        .onConflict((conflict) => conflict.column('id').doNothing())
        .returningAll()
        .executeTakeFirst();
      if (row === undefined)
        throw new ConflictException('This resource request ID is already in use.');
      const actor = { kind: 'runner', sandboxId: sandbox.id, sessionId: session.id } as const;
      await this.writeAudit(
        tx,
        sandbox,
        row,
        {
          action: 'sandbox.resources.request',
          actor,
          origin,
          outcome: 'success',
        },
        { tiers },
      );
      if (state === 'pending') {
        await this.notifications.raise(
          {
            sessionId: session.id,
            dedupeKey: row.id,
            subject: {
              type: 'resource_requested',
              cpus: input.cpus,
              memoryBytes: input.memoryBytes,
            },
          },
          tx,
        );
        await this.jobs.send(
          'sandbox.resources',
          {
            requestId: row.id,
            sandboxId: sandbox.id,
            stage: 'expire',
          },
          { db: tx, startAfter: row.expires_at },
        );
      } else {
        await this.writeAudit(
          tx,
          sandbox,
          row,
          {
            action: 'sandbox.resources.decide',
            actor: SYSTEM_ACTOR,
            outcome: refusal === null ? 'success' : 'denied',
          },
          { decision: refusal?.decision ?? (alreadyGranted ? 'already_granted' : 'auto_approve') },
        );
        if (state === 'applying') await this.queueApply(tx, row);
      }
      return { limits, request: requestView(row), changed: true };
    });
    if (result.changed) await this.signal(sessionId);
    return { limits: result.limits, request: result.request };
  }

  /**
   * Reads the sandbox's granted limits and optionally a request of this session.
   * @param grant - Authenticated runner grant.
   * @param sessionId - Session in that sandbox.
   * @param requestId - Request to poll, if any.
   * @returns The latest persisted status.
   */
  async status(
    grant: RunnerGrant,
    sessionId: string,
    requestId?: string,
  ): Promise<RunnerResourceStatus> {
    return this.db.transaction().execute(async (tx) => {
      await this.runnerSession(tx, grant, sessionId, false);
      if (requestId === undefined) {
        const sandbox = await tx
          .selectFrom('sandboxes')
          .select(['resource_cpus', 'resource_memory_bytes'])
          .where('id', '=', grant.sandboxId)
          .executeTakeFirst();
        return { limits: grantedComputeLimits(sandbox), request: null };
      }
      // A resize commits the new limits and request outcome together. Read
      // both in one statement so an approved receipt cannot carry stale limits.
      const request = await tx
        .selectFrom('resource_requests')
        .innerJoin('sandboxes', 'sandboxes.id', 'resource_requests.sandbox_id')
        .selectAll('resource_requests')
        .select(['sandboxes.resource_cpus', 'sandboxes.resource_memory_bytes'])
        .where('resource_requests.id', '=', requestId)
        .where('resource_requests.session_id', '=', sessionId)
        .where('sandboxes.id', '=', grant.sandboxId)
        .executeTakeFirst();
      if (request === undefined) throw new NotFoundException();
      return { limits: grantedComputeLimits(request), request: requestView(request) };
    });
  }

  /**
   * Accepts an approval or denial from a session writer (the owner, invited
   * editors, organization owners) or an organization admin of the session's
   * project. The audit entry records the approver and the role they used.
   * @param user - Signed-in approver.
   * @param sessionId - Session in which the request appeared.
   * @param requestId - Request to decide.
   * @param answer - Approval or denial.
   * @param origin - Request audit context.
   * @returns The resulting request state.
   */
  async decide(
    user: Me,
    sessionId: string,
    requestId: string,
    answer: ResourceDecision,
    origin: AuditOrigin,
  ): Promise<ResourceRequest> {
    const row = await this.db.transaction().execute(async (tx) => {
      // Refuse before any lookup; the role recorded is the one from the locked recheck.
      await this.approverRole(tx, sessionId, user);
      const original = await this.find(tx, sessionId, requestId);
      if (original === undefined) throw new NotFoundException();
      const sandbox = await this.lockSandbox(tx, original.sandbox_id);
      const session = await tx
        .selectFrom('sessions')
        .select(['owner_id', 'status', 'sandbox_id'])
        .where('id', '=', sessionId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (session === undefined || sandbox === undefined || session.sandbox_id !== sandbox.id) {
        throw new NotFoundException();
      }
      // Recheck under the session lock: access may have changed while waiting.
      const approvedAs = await this.approverRole(tx, sessionId, user);
      const current = await this.find(tx, sessionId, requestId);
      if (current === undefined) throw new NotFoundException();
      if (current.state !== 'pending') return current;
      if (await this.expired(tx, current.id)) return this.expire(tx, sandbox, current);
      if (answer.decision === 'deny') {
        return this.settle(
          tx,
          sandbox,
          current,
          'denied',
          'The request was denied.',
          {
            action: 'sandbox.resources.decide',
            outcome: 'denied',
            actor: userActor(user),
            origin,
          },
          { decidedAs: approvedAs },
        );
      }
      const active =
        sandbox.status === 'running' &&
        sandbox.generation === current.generation &&
        session.status !== 'stopping' &&
        !isTerminalSessionStatus(session.status);
      const refusal = active
        ? (await this.limitRefusalForSandbox(tx, sandbox.id, requestView(current).limits))?.message
        : 'The requesting sandbox is no longer running.';
      if (refusal !== undefined) {
        return this.settle(
          tx,
          sandbox,
          current,
          'denied',
          refusal,
          {
            action: 'sandbox.resources.decide',
            outcome: 'denied',
            actor: userActor(user),
            origin,
          },
          { decidedAs: approvedAs },
        );
      }
      const updated = await this.settle(
        tx,
        sandbox,
        current,
        'applying',
        null,
        {
          action: 'sandbox.resources.decide',
          outcome: 'success',
          actor: userActor(user),
          origin,
        },
        { decidedAs: approvedAs },
      );
      await this.queueApply(tx, current);
      return updated;
    });
    await this.signal(sessionId);
    return requestView(row);
  }

  /**
   * Checks who may decide: session writers, then admins of the project's organization.
   * @param tx - Decision transaction.
   * @param sessionId - Session of the request.
   * @param user - Signed-in user.
   * @returns The role the user decides with, recorded in the audit entry.
   * @throws HttpException 404 when the user cannot see the session, 403 when they are neither.
   */
  private async approverRole(
    tx: Tx,
    sessionId: string,
    user: Me,
  ): Promise<'session_writer' | 'organization_admin'> {
    try {
      await requireSessionWriteAccess(tx, sessionId, user.id);
      return 'session_writer';
    } catch (error) {
      // 404 (the session is not visible to the user) stays a 404.
      if (!(error instanceof HttpException) || error.getStatus() !== 403) throw error;
      const project = await tx
        .selectFrom('sessions')
        .innerJoin('projects', 'projects.id', 'sessions.project_id')
        .select('projects.organization_id')
        .where('sessions.id', '=', sessionId)
        .executeTakeFirst();
      if (project === undefined) throw error;
      const actor = await organizationActor(tx, project.organization_id, user);
      if (actor.role === 'admin' || actor.role === 'owner') return 'organization_admin';
      throw error;
    }
  }

  private async runnerSession(tx: Tx, grant: RunnerGrant, sessionId: string, write: boolean) {
    const refusal = await checkRunnerGrant(tx, grant, true);
    if (refusal !== null) {
      throw new HttpException(
        'Runner credential is no longer valid.',
        refusal === 'replaced' ? 401 : RUNNER_AUTH_HTTP_STATUS[refusal],
      );
    }
    const session = tx
      .selectFrom('sessions')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .select([
        'sessions.id',
        'sessions.last_seq',
        'sessions.status',
        'projects.settings',
        'projects.organization_id',
      ])
      .where('sessions.id', '=', sessionId)
      .where('sessions.sandbox_id', '=', grant.sandboxId)
      .where((eb) =>
        projectReferenceMembership(eb.ref('sessions.owner_id'), eb.ref('sessions.project_id')),
      );
    const row = await (write ? session.forNoKeyUpdate('sessions') : session).executeTakeFirst();
    if (row === undefined) throw new NotFoundException();
    return row;
  }

  private lockSandbox(tx: Tx, sandboxId: string) {
    return tx
      .selectFrom('sandboxes')
      .selectAll()
      .where('id', '=', sandboxId)
      .forNoKeyUpdate()
      .executeTakeFirst();
  }

  private find(db: DbOrTx, sessionId: string, requestId: string) {
    return db
      .selectFrom('resource_requests')
      .selectAll()
      .where('id', '=', requestId)
      .where('session_id', '=', sessionId)
      .executeTakeFirst();
  }

  private async expired(tx: Tx, id: string): Promise<boolean> {
    const row = await tx
      .selectFrom('resource_requests')
      .where('id', '=', id)
      .select(sql<boolean>`expires_at <= clock_timestamp()`.as('expired'))
      .executeTakeFirstOrThrow();
    return row.expired;
  }

  private async queueApply(tx: Tx, { id, sandbox_id, created_at }: RequestRow): Promise<void> {
    await this.jobs.send(
      'sandbox.resources',
      { requestId: id, sandboxId: sandbox_id, stage: 'apply' },
      { db: tx },
    );
    await this.jobs.send(
      'sandbox.resources',
      { requestId: id, sandboxId: sandbox_id, stage: 'recover' },
      { db: tx, startAfter: RECOVER_AFTER_SECONDS },
    );
    await this.jobs.send(
      'sandbox.resources',
      { requestId: id, sandboxId: sandbox_id, stage: 'expire' },
      { db: tx, startAfter: applicationDeadline(created_at) },
    );
  }

  private async work(data: ResizeJob, job: JobWithMetadata<ResizeJob>): Promise<void> {
    const signal = await this.jobs.attemptSignal(this.db, job);
    const changed = await this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lockSandbox(tx, data.sandboxId);
      const row = await tx
        .selectFrom('resource_requests')
        .selectAll()
        .select(sql<Date>`clock_timestamp()`.as('checked_at'))
        .where('id', '=', data.requestId)
        .where('sandbox_id', '=', data.sandboxId)
        .executeTakeFirst();
      if (sandbox === undefined || row === undefined) return;
      await this.jobs.assertActive(tx, job, signal);
      let result: RequestRow | undefined;
      if (data.stage === 'expire' && row.state === 'pending') {
        // The queue and the expiry use Postgres time. Requeue a job claimed before the deadline.
        if (await this.expired(tx, row.id)) result = await this.expire(tx, sandbox, row);
        else
          await this.jobs.send('sandbox.resources', data, { db: tx, startAfter: row.expires_at });
      }
      if (row.state === 'applying') {
        if (row.checked_at >= applicationDeadline(row.created_at)) {
          result = await this.settle(
            tx,
            sandbox,
            row,
            'failed',
            'The resource change did not finish within 15 minutes of the request.',
            { action: 'sandbox.resources.apply', actor: SYSTEM_ACTOR, outcome: 'failure' },
          );
        } else if (data.stage !== 'expire') {
          result = await this.apply(tx, sandbox, row, job, signal);
        }
      }
      await this.jobs.complete(tx, job, signal);
      return result?.session_id;
    });
    if (changed !== undefined) await this.signal(changed);
  }

  private async apply(
    tx: Tx,
    sandbox: SandboxRow,
    row: RequestRow,
    job: JobWithMetadata<ResizeJob>,
    signal: AbortSignal,
  ): Promise<RequestRow> {
    const limits = requestView(row).limits;
    const actor = { action: 'sandbox.resources.apply', actor: SYSTEM_ACTOR } as const;
    const session = await tx
      .selectFrom('sessions')
      .select(['sessions.status', 'sessions.sandbox_id'])
      .where('sessions.id', '=', row.session_id)
      .where((eb) =>
        projectReferenceMembership(eb.ref('sessions.owner_id'), eb.ref('sessions.project_id')),
      )
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (
      sandbox.status !== 'running' ||
      sandbox.generation !== row.generation ||
      session?.sandbox_id !== sandbox.id ||
      session.status === 'stopping' ||
      isTerminalSessionStatus(session.status)
    ) {
      return this.settle(
        tx,
        sandbox,
        row,
        'failed',
        'The requesting sandbox is no longer running.',
        { ...actor, outcome: 'failure' },
      );
    }
    const refusal = await this.limitRefusalForSandbox(tx, sandbox.id, limits);
    if (refusal !== null) {
      return this.settle(tx, sandbox, row, 'denied', refusal.message, {
        ...actor,
        outcome: 'denied',
      });
    }
    let resize: Awaited<ReturnType<SandboxProvider['resize']>>;
    try {
      resize = await this.provider.resize(sandbox.id, limits, signal);
    } catch (error) {
      await this.jobs.assertActive(tx, job, signal);
      if (!(error instanceof SandboxResizeRefused) && job.retryCount < job.retryLimit) throw error;
      return this.settle(
        tx,
        sandbox,
        row,
        'failed',
        error instanceof SandboxResizeRefused
          ? error.message
          : 'The provider could not confirm the resource change.',
        { ...actor, outcome: 'failure' },
      );
    }
    await this.jobs.assertActive(tx, job, signal);
    await tx
      .updateTable('sandboxes')
      .where('id', '=', sandbox.id)
      .set({
        resource_cpus: limits.cpus,
        resource_memory_bytes: limits.memoryBytes,
        resources_resized: true,
        updated_at: sql<Date>`clock_timestamp()`,
      })
      .execute();
    return this.settle(
      tx,
      sandbox,
      row,
      'approved',
      resize === 'scheduled'
        ? 'Kubernetes accepted the resize. The node may still be applying the limits.'
        : 'The sandbox limits were updated.',
      { ...actor, outcome: 'success' },
    );
  }

  private async limitRefusalForSandbox(tx: Tx, sandboxId: string, limits: SandboxComputeLimits) {
    const { layers, settings } = await this.policies.forSandbox(tx, sandboxId, true);
    const installation = await readSandboxSettings(tx, this.config);
    const starting = sandboxResourcesFor(
      layers,
      settings?.sandboxResources,
      this.config,
      installation,
    );
    return limitRefusal(
      limits,
      resolveSandboxTiers(layers, settings?.sandboxResources, installation),
      starting,
    );
  }

  private expire(tx: Tx, sandbox: SandboxRow, row: RequestRow) {
    return this.settle(tx, sandbox, row, 'expired', 'The approval window expired.', {
      action: 'sandbox.resources.decide',
      actor: SYSTEM_ACTOR,
      outcome: 'denied',
    });
  }

  private async settle(
    tx: Tx,
    sandbox: SandboxRow,
    row: RequestRow,
    state: ResourceRequestState,
    message: string | null,
    entry: Pick<AuditEntry, 'action' | 'actor' | 'origin' | 'outcome'>,
    extra?: Record<string, unknown>,
  ): Promise<RequestRow> {
    const updated = await tx
      .updateTable('resource_requests')
      .where('id', '=', row.id)
      .set({ state, message })
      .returningAll()
      .executeTakeFirstOrThrow();
    if (row.state === 'pending') {
      await tx
        .updateTable('notifications')
        .where('session_id', '=', row.session_id)
        .where('type', '=', 'resource_requested')
        .where('dedupe_key', '=', row.id)
        .where('read_at', 'is', null)
        .set({ read_at: sql<Date>`clock_timestamp()` })
        .execute();
    }
    await this.writeAudit(tx, sandbox, updated, entry, extra);
    return updated;
  }

  private async writeAudit(
    tx: Tx,
    sandbox: SandboxRow,
    row: RequestRow,
    entry: Pick<AuditEntry, 'action' | 'actor' | 'origin' | 'outcome'>,
    extra?: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.recordIn(tx, {
      ...entry,
      organizationId: sandbox.organization_id,
      target: { kind: 'sandbox', id: sandbox.id },
      metadata: {
        sessionId: row.session_id,
        requestId: row.id,
        state: row.state,
        cpus: row.cpus,
        memoryBytes: Number(row.memory_bytes),
        message: row.message,
        ...extra,
      },
    });
  }

  private async signal(sessionId: string): Promise<void> {
    this.bus.publish('session.changed', { sessionId });
    await this.notifications.signalSession(sessionId);
  }
}
