import { Inject, Injectable } from '@nestjs/common';
import {
  type AdminSandboxAction,
  type AdminSandboxList,
  type AdminSandboxListQuery,
  type AdminSandboxRow,
  type AdminSandboxStateFilter,
  type ApprovalMode,
  type Me,
  type PolicyLayers,
  PRIVATE_SESSION_TITLE,
  type SandboxLocation,
  type SandboxStatus,
  TERMINAL_SESSION_STATUSES,
  type SandboxProfile,
  type SandboxSettingsUpdate,
  type SandboxSettingsView,
  type OrganizationPolicy,
  StoredOrganizationPolicySchema,
} from '@app/protocol';
import { sql } from 'kysely';
import { type AuditOrigin, insertAuditEvent, userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import { readInstallationEgressRulesOnce } from '../egress/installation-egress-rules.js';
import type { ProjectRow } from '../db/schema.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { allowedProjectHosts, sandboxProfileFor } from '../organizations/policy-checks.js';
import { projectSettingsOf } from '../project-settings/project-settings.service.js';
import { SANDBOX_PROVIDER, type SandboxProvider } from '../sandbox/sandbox-provider.js';
import { SessionsService } from '../sessions/sessions.service.js';
import {
  readSandboxSettings,
  requireIsolationPrerequisites,
  sandboxSettingsView,
  requireDiskCapSupported,
  requireExpectedRefinements,
  withOneHome,
  writeSandboxSettings,
} from './sandbox-settings.js';
import { SandboxesService } from './sandboxes.service.js';

/** Statuses of each state filter; ended sandboxes are never listed. */
export const ADMIN_SANDBOX_STATUSES: Readonly<
  Record<Exclude<AdminSandboxStateFilter, 'all'>, readonly SandboxStatus[]>
> = {
  running: ['provisioning', 'starting', 'running', 'stopping'],
  paused: ['idle_stopping', 'sleeping', 'waking', 'wake_failed'],
};

/** Most rows one list returns, newest first. */
const MAX_ROWS = 1000;
/** How long the provider may take to answer the reachability check. */
const PROVIDER_CHECK_MS = 3000;

/** Statuses whose compute unit runs, so a usage sample describes it. */
const SAMPLED_STATUSES: readonly SandboxStatus[] = ['running', 'idle_stopping', 'stopping'];

interface Row {
  id: string;
  status: SandboxStatus;
  provider: string;
  resource_cpus: number | null;
  resource_memory_bytes: string | null;
  started_at: Date | null;
  organization_id: string;
  organization_name: string;
  project_id: string | null;
  project_name: string | null;
  project_settings: ProjectRow['settings'] | null;
  session_id: string | null;
  session_title: string | null;
  session_branch: string | null;
  session_driver: string | null;
  session_approval_mode: ApprovalMode | null;
  session_repo_url: string | null;
  owner_id: string | null;
  owner_name: string | null;
  session_count: number;
  injected_secrets: number;
  unpushed_changes: boolean | null;
  session_role: string | null;
  live_sessions:
    | {
        id: string;
        title: string;
        role: string;
        ownerId: string;
        owner: string;
        projectId: string | null;
      }[]
    | null;
  cpu_cores: number | null;
  memory_bytes: string | null;
  memory_limit_bytes: string | null;
  cpu_limit_cores: number | null;
  sampled_at: Date | null;
}

/**
 * Short repository name from a clone URL: `owner/name` without `.git`.
 *
 * @param url - HTTPS or scp-like (`git@host:owner/name.git`) URL.
 * @returns The path, or null when there is none.
 */
export function repositoryName(url: string | null): string | null {
  if (url === null) return null;
  const parsed = URL.parse(url);
  const path = parsed === null ? (/^[^@/]+@[^:]+:(.+)$/.exec(url)?.[1] ?? '') : parsed.pathname;
  const name = path
    .replace(/^\/+/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
  return name === '' ? null : name;
}

/**
 * The admin sandboxes screen: every live sandbox of the organizations an
 * administrator governs, with live usage, and the suspend, wake and stop
 * actions (docs/protocol.md, "Admin sandboxes").
 *
 * @remarks
 * Reads Postgres only, apart from one provider reachability check per list.
 * The usage comes from the runner's `resources.usage` samples, stored by the
 * gateway (`recordSandboxUsage`); the server never queries the engine for
 * statistics. Project-less sessions belong to their creator alone, so their
 * sandboxes are never listed.
 */
@Injectable()
export class AdminSandboxesService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('admin-sandboxes');
  }

  /**
   * Lists the live sandboxes of one organization, or of all of them.
   *
   * @param viewerId - The administrator: another account's private
   *   conversations show as {@link PRIVATE_SESSION_TITLE} to them.
   * @param organizationId - The organization, or null for every one (instance admin).
   * @param query - State and location filters.
   * @returns The list, its counts and locations.
   */
  async list(
    viewerId: string,
    organizationId: string | null,
    query: AdminSandboxListQuery,
  ): Promise<AdminSandboxList> {
    const [rows, reachable, { profile }] = await Promise.all([
      this.select(organizationId, null, query.changesFor ?? []),
      this.reachable(),
      readSandboxSettings(this.db, this.config),
    ]);
    const layers = new Map<string, Promise<PolicyLayers>>();
    const all = await Promise.all(rows.map((row) => this.toRow(row, layers, profile, viewerId)));
    const locations = new Map<string, SandboxLocation & { running: number }>();
    for (const row of all) {
      const entry = locations.get(row.location.id) ?? { ...row.location, running: 0 };
      if (ADMIN_SANDBOX_STATUSES.running.includes(row.status)) entry.running += 1;
      locations.set(row.location.id, entry);
    }
    const located =
      query.location === undefined ? all : all.filter((row) => row.location.id === query.location);
    const running = located.filter((row) => ADMIN_SANDBOX_STATUSES.running.includes(row.status));
    const paused = located.filter((row) => ADMIN_SANDBOX_STATUSES.paused.includes(row.status));
    const own = this.provider.location?.();
    return {
      provider: {
        name: this.provider.name,
        description:
          this.provider.name === 'kubernetes'
            ? `Kubernetes pods · one per session${own === undefined ? '' : ` · ${own.host}`}`
            : `Docker containers · one per session${own === undefined ? '' : ` · ${own.host}`}`,
        reachable,
      },
      locations: [...locations.values()].slice(0, 100),
      counts: { running: running.length, paused: paused.length, all: located.length },
      allOrganizations: organizationId === null,
      rows: query.state === 'running' ? running : query.state === 'paused' ? paused : located,
    };
  }

  /**
   * Saves sandbox settings from Settings › Sandboxes and records one
   * `settings.update` audit event naming the changed settings, in the same
   * transaction (nothing is recorded when no value changed).
   *
   * @remarks
   * The route authorizes the caller (an instance administrator). The values
   * apply to the next read on every server: nothing is cached.
   * @param user - The administrator saving.
   * @param update - The settings to change.
   * @param origin - Where the request came from, for the audit log.
   * @returns The settings after the change.
   * @throws HttpException 400 `sandbox_settings_invalid` or `sandbox_isolation_unsupported`
   *   (see `writeSandboxSettings` and `requireIsolationPrerequisites`).
   */
  async saveSettings(
    user: Me,
    update: SandboxSettingsUpdate,
    origin: AuditOrigin,
  ): Promise<SandboxSettingsView> {
    await requireIsolationPrerequisites(update, this.provider);
    requireDiskCapSupported(update, this.config);
    // One transaction: a refused save (settings or policy) changes neither
    // and records no audit event.
    await this.db.transaction().execute(async (tx) => {
      const changed = await writeSandboxSettings(tx, this.config, user, update);
      const policyFields = await this.foldPolicy(tx, user, update);
      if (policyFields.length > 0) {
        await insertAuditEvent(tx, {
          action: 'organization.policy_update',
          actor: userActor(user),
          target: { kind: 'organization', id: policyFields.organizationId },
          organizationId: policyFields.organizationId,
          outcome: 'success',
          origin,
          metadata: { policyFields: [...policyFields], from: 'sandbox settings' },
        });
      }
      if (changed.length > 0 || policyFields.length > 0) {
        await insertAuditEvent(tx, {
          action: 'settings.update',
          actor: userActor(user),
          target: { kind: 'instance', id: null },
          outcome: 'success',
          origin,
          // Both changes: a value saved, and the policy refinement it replaced.
          metadata: {
            settings: changed,
            ...(policyFields.length > 0 ? { policyFields: [...policyFields] } : {}),
          },
        });
      }
    });
    return sandboxSettingsView(this.db, this.config, this.provider.name, true);
  }

  /**
   * Applies the policy part of a save of Settings › Sandboxes in its
   * transaction, through the policy's own save (its locks and checks): the
   * refinements the save folds are removed and the disk cap is set or
   * removed. Nothing is written when the policy already holds the result.
   * @param tx - The save's transaction.
   * @param user - The instance administrator saving.
   * @param update - The settings saved.
   * @returns The policy fields changed, with the organization.
   */
  private async foldPolicy(
    tx: Tx,
    user: Me,
    update: SandboxSettingsUpdate,
  ): Promise<string[] & { organizationId: string | null }> {
    const none = Object.assign([] as string[], { organizationId: null });
    if (
      (update.fold ?? []).length === 0 &&
      update.diskBytes === undefined &&
      update.removePolicyPidsLimit !== true
    ) {
      return none;
    }
    const row = await tx
      .selectFrom('organizations')
      .select(['id', 'policy'])
      .orderBy('is_default', 'desc')
      .executeTakeFirst();
    if (row === undefined) return none;
    const stored = StoredOrganizationPolicySchema.parse(row.policy);
    const next = withOneHome(stored, update);
    const fields = (Object.keys({ ...stored, ...next }) as (keyof OrganizationPolicy)[]).filter(
      (field) => JSON.stringify(stored[field]) !== JSON.stringify(next[field]),
    );
    if (fields.length === 0) return none;
    await this.policies.replace(
      user,
      null,
      (current) => {
        // Under the policy lock: what the page showed must still be so.
        requireExpectedRefinements(current, update);
        return withOneHome(current, update);
      },
      tx,
    );
    return Object.assign([...fields] as string[], { organizationId: row.id });
  }

  /**
   * Suspends, wakes, stops or resets one sandbox of an organization, and audits it.
   *
   * @param user - The administrator (authorized by the route).
   * @param organizationId - Organization of the route.
   * @param sandboxId - The sandbox.
   * @param action - What to do.
   * @param origin - Where the request came from, for the audit log.
   * @throws HttpException 404 when the sandbox is not a live sandbox of the
   *   organization; 409 when its state does not allow the action; 503
   *   `provider_unavailable` when the provider fails (audited as a failure).
   */
  async act(
    user: Me,
    organizationId: string,
    sandboxId: string,
    action: AdminSandboxAction,
    origin: AuditOrigin,
  ): Promise<void> {
    const [row] = await this.select(organizationId, sandboxId);
    if (row === undefined) throw apiError(404, 'Sandbox not found', { code: 'not_found' });
    let refusal: Refusal | null;
    try {
      refusal = await this.apply(user, row, action);
    } catch (error) {
      await this.audit.record({
        action: AUDIT_ACTION[action],
        actor: userActor(user),
        target: { kind: 'sandbox', id: sandboxId },
        outcome: 'failure',
        origin,
        organizationId,
        projectId: row.project_id ?? undefined,
        metadata: { via: 'admin', sessionId: row.session_id ?? undefined, status: row.status },
      });
      this.logger.warn('admin sandbox action failed', { sandboxId, action, error: String(error) });
      throw apiError(503, 'The sandbox provider did not complete the action; try again', {
        code: 'provider_unavailable',
      });
    }
    await this.audit.record({
      action: AUDIT_ACTION[action],
      actor: userActor(user),
      target: { kind: 'sandbox', id: sandboxId },
      outcome: refusal === null ? 'success' : 'denied',
      origin,
      organizationId,
      projectId: row.project_id ?? undefined,
      metadata: {
        via: 'admin',
        sessionId: row.session_id ?? undefined,
        sessionCount: row.session_count,
        status: row.status,
        ...(refusal === null ? {} : { reason: refusal.code }),
      },
    });
    if (refusal !== null)
      throw apiError(refusal.status ?? 409, refusal.message, { code: refusal.code });
  }

  private async apply(user: Me, row: Row, action: AdminSandboxAction): Promise<Refusal | null> {
    switch (action) {
      case 'reset': {
        const admin = user.displayName ?? user.email;
        const outcome = await this.sandboxes.resetToCleanImage(
          row.id,
          `The sandbox was reset to a clean image by ${admin}. Uncommitted and unpushed work in it was lost; the agent starts a new conversation on a fresh clone. Resend any unfinished prompts.`,
        );
        if (outcome === 'requested') return null;
        if (typeof outcome === 'object')
          return { code: 'quota', message: outcome.quota, status: 429 };
        return {
          code: outcome === 'shared' ? 'shared_workspace' : outcome,
          message:
            outcome === 'busy'
              ? 'The sandbox is changing state, a session is stopping, or a handoff is open; try again once it settles'
              : outcome === 'shared'
                ? 'Sessions in this sandbox share one workspace, and its runner image may not rebuild it (an older runner, or an image tag the provider cannot verify): pin the project image by digest or start new sessions on a current image'
                : 'The sandbox has no live session to reset',
        };
      }
      case 'sleep': {
        const outcome = await this.sandboxes.requestSleep(row.id);
        if (outcome === 'requested') return null;
        return {
          code: outcome,
          message:
            outcome === 'busy'
              ? 'A session in this sandbox is working or has queued commands; suspend it once it is idle'
              : outcome === 'unsupported'
                ? 'This sandbox cannot be suspended: its runner is disconnected, too old, or keeps no workspace volume'
                : 'Only a running sandbox can be suspended',
        };
      }
      case 'wake':
        return (await this.sandboxes.requestWake(row.id)) === 'requested'
          ? null
          : { code: 'not_sleeping', message: 'Only a suspended sandbox can be woken' };
      case 'stop': {
        // One transaction under the sandbox lock a join takes
        // (`lockSharedSandbox`, FOR NO KEY UPDATE): a worker joining
        // concurrently either commits first and is stopped here too, or
        // waits and then finds its source stopping.
        const stopped = await this.db.transaction().execute(async (tx) => {
          await tx
            .selectFrom('sandboxes')
            .select('id')
            .where('id', '=', row.id)
            .forNoKeyUpdate()
            .executeTakeFirst();
          const live = await tx
            .selectFrom('sessions')
            .select('id')
            .where('sandbox_id', '=', row.id)
            .where('status', 'not in', TERMINAL_SESSION_STATUSES)
            .where('status', '!=', 'stopping')
            .orderBy('id')
            .execute();
          const ids: { sessionId: string; sandboxId: string }[] = [];
          for (const { id } of live) {
            // No actor: the route already authorized the administrator, who
            // may not be a member of the session's project.
            const sandboxId = await this.sessions.stopIn(tx, id);
            if (sandboxId !== null) ids.push({ sessionId: id, sandboxId });
          }
          return ids;
        });
        for (const { sessionId, sandboxId } of stopped)
          this.sessions.notifyStopping(sessionId, sandboxId);
        return stopped.length > 0
          ? null
          : { code: 'not_running', message: 'The sandbox is already stopping' };
      }
    }
  }

  private async reachable(): Promise<boolean> {
    // One bounded request per list: every open admin page polls this route.
    if (this.provider.probe === undefined) return true;
    try {
      await this.provider.probe(AbortSignal.timeout(PROVIDER_CHECK_MS));
      return true;
    } catch (error) {
      this.logger.warn('sandbox provider unreachable', { error: String(error) });
      return false;
    }
  }

  private async select(
    organizationId: string | null,
    sandboxId: string | null,
    changesFor: readonly string[] = [],
  ): Promise<Row[]> {
    const statuses = [...ADMIN_SANDBOX_STATUSES.running, ...ADMIN_SANDBOX_STATUSES.paused];
    const terminal = sql.join([...TERMINAL_SESSION_STATUSES]);
    const result = await sql<Row>`
      select b.id, b.status, b.provider, b.resource_cpus, b.resource_memory_bytes, b.started_at,
        o.id as organization_id, o.name as organization_name,
        p.id as project_id, p.name as project_name, p.settings as project_settings,
        s.id as session_id, coalesce(s.title, s.name) as session_title, s.branch as session_branch,
        s.role as session_role,
        s.driver as session_driver, s.approval_mode as session_approval_mode,
        s.repo_url as session_repo_url,
        u.id as owner_id, coalesce(u.display_name, u.email) as owner_name,
        (select count(*)::int from sessions l
          where l.sandbox_id = b.id and l.status not in (${terminal})) as session_count,
        (select count(distinct r.name)::int from sandbox_environment_redactions r
          where r.sandbox_id = b.id) as injected_secrets,
        -- Unknown (null) when a live session has no Git checkout: no turn
        -- reports files.changed there, so no change does not mean none.
        case when b.id = any(${[...changesFor]}::uuid[]) and not exists (
          select 1 from sessions n
          where n.sandbox_id = b.id and n.status not in (${terminal})
            and n.repo_url is null
            and coalesce(jsonb_array_length(n.repository_snapshot), 0) = 0
        ) then exists (
          select 1 from sessions c
          where c.sandbox_id = b.id and c.status not in (${terminal})
            and coalesce((select max(e.seq) from session_events e
              where e.session_id = c.id and e.type = 'files.changed'), 0)
              > coalesce((select max(e.seq) from session_events e
              where e.session_id = c.id and e.type = 'branch.pushed'), 0)
        ) end as unpushed_changes,
        case when b.id = any(${[...changesFor]}::uuid[]) then (
          select coalesce(json_agg(json_build_object(
            'id', v.id, 'title', coalesce(v.title, v.name), 'role', v.role,
            'ownerId', v.owner_id, 'owner', coalesce(vu.display_name, vu.email, ''),
            'projectId', v.project_id
          ) order by v.created_at, v.id), '[]'::json)
          from sessions v left join users vu on vu.id = v.owner_id
          where v.sandbox_id = b.id and v.status not in (${terminal})
        ) end as live_sessions,
        usage.cpu_cores, usage.memory_bytes, usage.memory_limit_bytes, usage.cpu_limit_cores,
        usage.sampled_at
      from sandboxes b
      left join projects p on p.id = b.project_id
      left join lateral (
        select * from sessions x
        where x.sandbox_id = b.id and x.status not in (${terminal})
        order by x.created_at, x.id limit 1
      ) s on true
      -- A project-less session's sandbox belongs to the organization of its
      -- session's agent account, as budgets and the kill switch count it.
      join organizations o on o.id = coalesce(p.organization_id, s.agent_account_organization_id)
      left join users u on u.id = s.owner_id
      left join sandbox_resource_usage usage
        on usage.sandbox_id = b.id and usage.generation = b.generation
      where b.status in (${sql.join(statuses)})
        and (${organizationId}::uuid is null or o.id = ${organizationId}::uuid)
        and (${sandboxId}::uuid is null or b.id = ${sandboxId}::uuid)
      order by b.started_at desc nulls first, b.created_at desc, b.id
      limit ${MAX_ROWS}
    `.execute(this.db);
    return result.rows;
  }

  private async toRow(
    row: Row,
    layersCache: Map<string, Promise<PolicyLayers>>,
    installationProfile: SandboxProfile,
    viewerId: string | null = null,
  ): Promise<AdminSandboxRow> {
    // The policy scope provisioning used (`forSandbox`): the project's
    // organization, or the instance policy alone for a project-less sandbox.
    const scope = row.project_id === null ? null : row.organization_id;
    const key = scope ?? '';
    let layers = layersCache.get(key);
    if (layers === undefined) {
      layers = this.policies.layers(this.db, scope);
      layersCache.set(key, layers);
    }
    const policy = await layers;
    const repository = repositoryName(row.session_repo_url);
    const restricted = this.config.egress.mode === 'restricted';
    let allowlistSize: number | null = null;
    if (restricted) {
      const hosts =
        row.project_settings === null
          ? []
          : projectSettingsOf({ settings: row.project_settings }).egress.allowedHosts;
      allowlistSize =
        (await readInstallationEgressRulesOnce(layersCache, this.db, this.config)).length +
        allowedProjectHosts(policy, hosts).length +
        (repository === null ? 0 : 1);
    }
    const own = this.provider.location?.();
    const host = row.provider === this.provider.name && own !== undefined ? own.host : 'unknown';
    const label =
      row.provider === this.provider.name && own !== undefined
        ? own.label
        : `${row.provider} · unknown`;
    const sampled = SAMPLED_STATUSES.includes(row.status) && row.sampled_at !== null;
    return {
      sandboxId: row.id,
      status: row.status,
      organization: { id: row.organization_id, name: row.organization_name },
      project:
        row.project_id === null ? null : { id: row.project_id, name: row.project_name ?? '' },
      session:
        row.session_id === null || row.owner_id === null
          ? null
          : {
              id: row.session_id,
              title: visibleTitle(
                row.session_title ?? '',
                row.session_role,
                row.owner_id,
                viewerId,
                row.project_id === null,
              ),
              branch: isPrivate(row.session_role, row.owner_id, viewerId, row.project_id === null)
                ? null
                : row.session_branch,
              driver: row.session_driver ?? '',
              approvalMode: row.session_approval_mode ?? 'approve_for_me',
              owner: { id: row.owner_id, name: row.owner_name ?? '' },
            },
      sessionCount: row.session_count,
      // Another account's project-less session is private, its clone URL too.
      repository: isPrivate(row.session_role, row.owner_id, viewerId, row.project_id === null)
        ? null
        : repository,
      location: { id: `${row.provider}:${host}`, provider: row.provider, host, label },
      granted:
        row.resource_cpus === null || row.resource_memory_bytes === null
          ? null
          : { cpus: row.resource_cpus, memoryBytes: Number(row.resource_memory_bytes) },
      usage:
        !sampled || row.cpu_cores === null || row.memory_bytes === null || row.sampled_at === null
          ? null
          : {
              cpuCores: row.cpu_cores,
              memoryBytes: Number(row.memory_bytes),
              memoryLimitBytes:
                row.memory_limit_bytes === null ? null : Number(row.memory_limit_bytes),
              cpuLimitCores: row.cpu_limit_cores,
              sampledAt: row.sampled_at.toISOString(),
            },
      egress: { mode: restricted ? 'restricted' : 'open', allowlistSize },
      isolation: {
        unit: row.provider === 'kubernetes' ? 'pod' : 'container',
        profile: sandboxProfileFor(policy, installationProfile),
      },
      dockerAccess: 'none',
      injectedSecrets: row.injected_secrets,
      ...(row.unpushed_changes === null ? {} : { unpushedChanges: row.unpushed_changes }),
      ...(row.live_sessions === null
        ? {}
        : {
            sessions: row.live_sessions.slice(0, 200).map((session) => ({
              id: session.id,
              title: visibleTitle(
                session.title,
                session.role,
                session.ownerId,
                viewerId,
                session.projectId === null,
              ),
              owner: session.owner,
            })),
          }),
      startedAt: row.started_at?.toISOString() ?? null,
    };
  }
}

/** Why an admin action was refused, and the HTTP status of the answer (409 by default). */
interface Refusal {
  code: string;
  message: string;
  status?: number;
}

/**
 * Tells whether a session is private to the viewer: only its owner reads an
 * orchestrator conversation or a project-less session.
 *
 * @param role - Its role.
 * @param ownerId - Its owner.
 * @param viewerId - The administrator, or null when no one views it.
 * @param projectLess - Whether it has no project.
 * @returns True for another account's private session.
 */
function isPrivate(
  role: string | null,
  ownerId: string | null,
  viewerId: string | null,
  projectLess: boolean,
): boolean {
  return (role === 'orchestrator' || projectLess) && ownerId !== viewerId;
}

/**
 * A session title as the viewer may see it: another account's orchestrator
 * conversation or project-less session is private (only its owner reads it).
 *
 * @param title - The session's title.
 * @param role - Its role.
 * @param ownerId - Its owner.
 * @param viewerId - The administrator, or null when no one views it.
 * @param projectLess - Whether the session has no project.
 * @returns The title, or {@link PRIVATE_SESSION_TITLE}.
 */
export function visibleTitle(
  title: string,
  role: string | null,
  ownerId: string | null,
  viewerId: string | null,
  projectLess = false,
): string {
  return isPrivate(role, ownerId, viewerId, projectLess) ? PRIVATE_SESSION_TITLE : title;
}

/** Audit action of each admin action. */
const AUDIT_ACTION = {
  sleep: 'sandbox.sleep',
  wake: 'sandbox.wake',
  stop: 'sandbox.stop',
  reset: 'sandbox.reset',
} as const satisfies Record<AdminSandboxAction, string>;
