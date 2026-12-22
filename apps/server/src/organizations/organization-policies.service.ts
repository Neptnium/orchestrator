import { Inject, Injectable } from '@nestjs/common';
import {
  OrganizationPolicySchema,
  StoredOrganizationPolicySchema,
  sandboxApprovalMaxRefusals,
  ProjectSettingsSchema,
  type Me,
  type OrganizationPolicy,
  type PolicyLayers,
  type PolicySettings,
  type SandboxComputeLimits,
  type SandboxResourceBounds,
} from '@app/protocol';
import { sql } from 'kysely';
import { apiError } from '../common/api-error.js';
import { readSandboxSettings, type SandboxSettings } from '../sandboxes/sandbox-settings.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import { organizationActor, organizationError, requireAction } from './organization-access.js';
import { lockOrganization } from './organizations.service.js';
import {
  projectPolicyViolations,
  resolveSandboxTiers,
  sandboxTierRefusals,
} from './policy-checks.js';

/**
 * The size tiers of sandbox resources, without the disk and process caps.
 * @param limits - The policy's sandbox resources.
 * @returns The three tiers, for a comparison.
 */
function tiersOf(limits: OrganizationPolicy['sandboxResources']) {
  return [limits?.default, limits?.autoApproveMax, limits?.approvalMax];
}

// Keep long-running provisioning transactions outside the organization row's
// governance lock.
async function lockPolicyScope(db: DbOrTx, organizationId: string, shared: boolean) {
  const key = `orch.policies.organization.${organizationId.toLowerCase()}`;
  if (shared) {
    await sql`select pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`.execute(db);
  } else {
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(db);
  }
}

/**
 * Computes a policy from the stored one, for
 * {@link OrganizationPoliciesService.replace}: a page that edits some fields
 * returns the stored policy with those fields changed, and every other
 * field stays as the transaction read it.
 */
export type PolicyUpdater = (stored: OrganizationPolicy) => OrganizationPolicy;

/**
 * The Postgres policy store shared by every settings and session entry point.
 *
 * @remarks
 * There is one policy layer: the organization's. The instance policy
 * defaults were folded into it (migration `merge-instance-policy`); the
 * table `instance_policy_defaults` is no longer read or written and goes in
 * a later release. An installation has one organization, so a caller
 * without an organization at hand (a session without a project, the former
 * instance routes) gets that organization's policy.
 */
@Injectable()
export class OrganizationPoliciesService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Reads the current policy, with an optional lock held until the enforcing transaction commits.
   * @param db - Connection or transaction.
   * @param organizationId - Project organization, or null for the installation's organization.
   * @param lock - True to serialize validation with policy changes inside a transaction.
   * @returns The policy as the one layer to enforce; none before the first organization exists.
   * @throws HttpException 404 when a named organization does not exist.
   */
  async layers(db: DbOrTx, organizationId: string | null, lock = false): Promise<PolicyLayers> {
    const id = organizationId ?? (await this.installationOrganization(db));
    if (id === null) return [];
    if (lock) await lockPolicyScope(db, id, true);
    const row = await db
      .selectFrom('organizations')
      .select('policy')
      .where('id', '=', id)
      .executeTakeFirst();
    if (row === undefined) {
      if (organizationId === null) return [];
      throw organizationError('not_found');
    }
    return [{ scope: 'organization', policy: StoredOrganizationPolicySchema.parse(row.policy) }];
  }

  /**
   * Finds the installation's one organization.
   * @param db - Connection or transaction.
   * @returns Its id, or null before the first account created it.
   */
  private async installationOrganization(db: DbOrTx): Promise<string | null> {
    const row = await db
      .selectFrom('organizations')
      .select('id')
      .where('is_default', '=', true)
      .executeTakeFirst();
    return row?.id ?? null;
  }

  /**
   * Replaces the stored policy under the same authorization used at the route.
   *
   * @remarks
   * With `organizationId` null the call comes from the former instance
   * defaults route, kept as an alias for one release: an instance
   * administrator replaces the organization's policy, whose team approvals
   * (which that route never carried) are kept. Only an organization owner
   * changes the anonymous artifact links setting, through either route.
   *
   * An {@link PolicyUpdater} instead of a policy changes some fields only:
   * it gets the stored policy inside this transaction, after the policy
   * locks are taken, so a change made meanwhile on another page is kept.
   * Its result is checked against the resource ceiling only when it changes
   * the tiers.
   * @param user - Authenticated editor.
   * @param organizationId - Organization to change, or null for the alias.
   * @param policy - Full replacement, or an updater of the stored policy.
   * @returns The current policy and affected projects.
   * @throws HttpException 400 for a tier above the installation ceiling, 403
   *   without the permission, 409 `organization_missing` before the first
   *   organization exists.
   */
  replace(
    user: Me,
    organizationId: string | null,
    policy: OrganizationPolicy | PolicyUpdater,
  ): Promise<PolicySettings>;
  /**
   * Replaces the policy inside the caller's transaction, which then also
   * holds the policy locks until it ends: a page that saves other rows with
   * the policy commits or refuses both together.
   * @param user - Authenticated editor.
   * @param organizationId - Organization to change, or null for the alias.
   * @param policy - Full replacement, or an updater of the stored policy.
   * @param tx - The caller's transaction.
   * @returns Nothing: the caller reads what it needs in its transaction.
   * @throws HttpException as the other overload.
   */
  replace(
    user: Me,
    organizationId: string | null,
    policy: OrganizationPolicy | PolicyUpdater,
    tx: Tx,
  ): Promise<undefined>;
  async replace(
    user: Me,
    organizationId: string | null,
    policy: OrganizationPolicy | PolicyUpdater,
    outer?: Tx,
  ): Promise<PolicySettings | undefined> {
    const body = async (tx: Tx): Promise<void> => {
      const refuseTeams = () =>
        apiError(400, 'Teams belong to an organization: set their approvals there', {
          code: 'team_policy_at_instance',
        });
      const alias = organizationId === null;
      if (alias) {
        requireAction(
          { instanceAdmin: user.admin === true, role: null },
          'instance.policies.manage',
        );
        if (typeof policy !== 'function' && policy.teamApprovalsToMerge !== undefined) {
          throw refuseTeams();
        }
      }
      const id = organizationId ?? (await this.installationOrganization(tx));
      if (id === null) {
        throw apiError(409, 'Create the first account before setting a policy', {
          code: 'organization_missing',
        });
      }
      await lockPolicyScope(tx, id, false);
      await lockOrganization(tx, id);
      const actor = await organizationActor(tx, id, user);
      if (!alias) requireAction(actor, 'organization.policies.manage');
      // The anonymous artifact links setting is the organization owner's,
      // whichever route is used: an instance administrator is not one by right.
      const owner = actor.role === 'owner';
      const row = await tx
        .selectFrom('organizations')
        .select('policy')
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      const stored = StoredOrganizationPolicySchema.parse(row.policy);
      const next =
        typeof policy === 'function' ? OrganizationPolicySchema.parse(policy(stored)) : policy;
      if (
        alias &&
        typeof policy === 'function' &&
        JSON.stringify(next.teamApprovalsToMerge) !== JSON.stringify(stored.teamApprovalsToMerge)
      ) {
        throw refuseTeams();
      }
      // An updater that leaves the tiers as stored is not refused for them: a
      // tier saved under a higher ceiling stays readable (and clamped), and
      // must not block a change of other fields, the disk and process caps
      // of the same sandbox resources included.
      if (
        typeof policy !== 'function' ||
        JSON.stringify(tiersOf(next.sandboxResources)) !==
          JSON.stringify(tiersOf(stored.sandboxResources))
      ) {
        this.requireTiers(next, stored, (await readSandboxSettings(tx, this.config)).resourceMax);
      }
      let replacement: OrganizationPolicy = alias
        ? {
            ...next,
            ...(stored.teamApprovalsToMerge === undefined
              ? {}
              : { teamApprovalsToMerge: stored.teamApprovalsToMerge }),
          }
        : await this.ownTeams(tx, id, next, stored);
      if (!owner) {
        const before = stored.allowAnonymousArtifactLinks;
        if (
          next.allowAnonymousArtifactLinks !== undefined &&
          next.allowAnonymousArtifactLinks !== before
        ) {
          throw apiError(
            403,
            'Only organization owners can change the anonymous artifact links policy',
            {
              code: 'anonymous_artifact_policy_owner_required',
            },
          );
        }
        replacement = { ...replacement, allowAnonymousArtifactLinks: before };
      }
      await tx
        .updateTable('organizations')
        .set({ policy: JSON.stringify(replacement) })
        .where('id', '=', id)
        .execute();
    };
    if (outer !== undefined) {
      await body(outer);
      return undefined;
    }
    await this.db.transaction().execute(body);
    return this.settings(organizationId);
  }

  /**
   * Checks the team layer of a replacement: a team that was deleted since
   * the policy was saved is dropped; a team that is not one of this
   * organization's, and was not saved before, is refused.
   * @param db - The replacing transaction.
   * @param organizationId - The organization whose policy is replaced.
   * @param policy - The replacement.
   * @param stored - The policy saved before.
   * @returns The replacement without deleted teams.
   * @throws HttpException 400 `unknown_team` naming the first unknown team.
   */
  private async ownTeams(
    db: DbOrTx,
    organizationId: string,
    policy: OrganizationPolicy,
    stored: OrganizationPolicy,
  ): Promise<OrganizationPolicy> {
    const entries = Object.entries(policy.teamApprovalsToMerge ?? {});
    if (entries.length === 0) return policy;
    const own = await db
      .selectFrom('teams')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where(
        'id',
        'in',
        entries.map(([id]) => id),
      )
      .execute();
    const known = new Set(own.map(({ id }) => id));
    const saved = stored.teamApprovalsToMerge ?? {};
    const unknown = entries.find(([id]) => !known.has(id) && !(id in saved));
    if (unknown !== undefined) {
      throw apiError(400, `Team ${unknown[0]} is not a team of this organization`, {
        code: 'unknown_team',
      });
    }
    const kept = entries.filter(([id]) => known.has(id));
    const { teamApprovalsToMerge: _dropped, ...rest } = policy;
    return kept.length === 0 ? rest : { ...rest, teamApprovalsToMerge: Object.fromEntries(kept) };
  }

  /**
   * Reports incompatible projects from a consistent database snapshot.
   * @param organizationId - Organization to inspect, or null for the former
   *   instance route, which answers with the installation's organization
   *   without its team approvals.
   * @returns The saved policy, the bounds of its sandbox tiers and settings violations.
   */
  async settings(organizationId: string | null): Promise<PolicySettings> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        const id = organizationId ?? (await this.installationOrganization(tx));
        const layers = id === null ? [] : await this.layers(tx, id);
        const sandbox = await readSandboxSettings(tx, this.config);
        const projects =
          id === null
            ? []
            : await tx
                .selectFrom('projects')
                .select(['id', 'name', 'settings'])
                .where('organization_id', '=', id)
                .orderBy('name')
                .orderBy('id')
                .execute();
        const affectedProjects = projects.flatMap(({ id: projectId, name, settings }) => {
          const violations = projectPolicyViolations(
            layers,
            ProjectSettingsSchema.parse(settings),
            this.config,
            sandbox,
          );
          return violations.length === 0 ? [] : [{ id: projectId, name, violations }];
        });
        const policy = layers[0]?.policy ?? {};
        // The former instance route never carried team approvals and refuses
        // them on a write: it does not send them either, so what it returns
        // can be sent back.
        const { teamApprovalsToMerge: _teams, ...withoutTeams } = policy;
        return {
          policy: organizationId === null ? withoutTeams : policy,
          instanceDefaults: {},
          sandboxResourceBounds: this.bounds(sandbox),
          affectedProjects,
        };
      });
  }

  /**
   * Refuses tier values above the installation ceiling.
   * @param policy - Policy being saved.
   * @param saved - Stored policy: an unchanged migrated approval maximum stays accepted.
   * @param ceiling - The installation ceiling (Settings › Sandboxes).
   * @throws HttpException 400 naming each tier above the ceiling or approval maximum below the wake floor.
   */
  private requireTiers(
    policy: OrganizationPolicy,
    saved: OrganizationPolicy,
    ceiling: SandboxComputeLimits,
  ): void {
    const refusals = [
      ...sandboxApprovalMaxRefusals(policy.sandboxResources, saved.sandboxResources).map(
        ({ message }) => message,
      ),
      ...sandboxTierRefusals(policy.sandboxResources, ceiling),
    ];
    if (refusals.length > 0) {
      throw apiError(400, refusals.join(' '), { code: 'sandbox_resource_tier_above_bound' });
    }
  }

  /**
   * Gives the installation ceiling and the tiers a policy without values gets.
   * @param sandbox - The installation's sandbox settings.
   * @returns Values shown next to the tier fields.
   */
  private bounds(sandbox: SandboxSettings): SandboxResourceBounds {
    return {
      ceiling: sandbox.resourceMax,
      inherited: resolveSandboxTiers([], undefined, sandbox).tiers,
    };
  }

  /**
   * Loads the project constraints and the sandbox session's recorded agent settings.
   * @param db - Connection or transaction.
   * @param sandboxId - Sandbox awaiting provisioning.
   * @param lock - Whether policy changes should wait for this transaction.
   * @returns Inputs for the provision-time checks and resource resolution.
   */
  async forSandbox(db: DbOrTx, sandboxId: string, lock = false) {
    const session = await db
      .selectFrom('sessions')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .select([
        'projects.organization_id',
        'projects.settings',
        'sessions.driver',
        'sessions.model',
        'sessions.approval_mode',
      ])
      .where('sessions.sandbox_id', '=', sandboxId)
      .orderBy('sessions.created_at')
      .limit(1)
      .executeTakeFirst();
    return {
      layers: await this.layers(db, session?.organization_id ?? null, lock),
      settings: session?.settings == null ? null : ProjectSettingsSchema.parse(session.settings),
      session,
    };
  }
}
