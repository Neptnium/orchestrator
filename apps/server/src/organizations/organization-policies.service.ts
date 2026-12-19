import { Inject, Injectable } from '@nestjs/common';
import {
  OrganizationPolicySchema,
  sandboxApprovalMaxRefusals,
  ProjectSettingsSchema,
  type Me,
  type OrganizationPolicy,
  type PolicyLayers,
  type PolicySettings,
  type SandboxResourceBounds,
} from '@app/protocol';
import { sql } from 'kysely';
import { apiError } from '../common/api-error.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import { organizationActor, organizationError, requireAction } from './organization-access.js';
import { lockOrganization } from './organizations.service.js';
import {
  projectPolicyViolations,
  resolveSandboxTiers,
  sandboxTierRefusals,
} from './policy-checks.js';

// Keep long-running provisioning transactions outside the organization row's
// governance lock. Readers acquire the instance scope before the organization.
async function lockPolicyScope(db: DbOrTx, organizationId: string | null, shared: boolean) {
  const scope =
    organizationId === null ? 'instance' : `organization.${organizationId.toLowerCase()}`;
  const key = `orch.policies.${scope}`;
  if (shared) {
    await sql`select pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`.execute(db);
  } else {
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(db);
  }
}

/** The Postgres policy store shared by every settings and session entry point. */
@Injectable()
export class OrganizationPoliciesService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Reads current policies, with optional locks held until the enforcing transaction commits.
   * @param db - Connection or transaction.
   * @param organizationId - Project organization, or null for only the instance defaults.
   * @param lock - True to serialize validation with policy changes inside a transaction.
   * @returns Policies in enforcement order.
   */
  async layers(db: DbOrTx, organizationId: string | null, lock = false): Promise<PolicyLayers> {
    if (lock) {
      await lockPolicyScope(db, null, true);
      if (organizationId !== null) await lockPolicyScope(db, organizationId, true);
    }
    const instance = await db
      .selectFrom('instance_policy_defaults')
      .select('policy')
      .executeTakeFirstOrThrow();
    const layers: PolicyLayers = [
      { scope: 'instance', policy: OrganizationPolicySchema.parse(instance.policy) },
    ];
    if (organizationId !== null) {
      const row = await db
        .selectFrom('organizations')
        .select('policy')
        .where('id', '=', organizationId)
        .executeTakeFirst();
      if (row === undefined) throw organizationError('not_found');
      layers.push({ scope: 'organization', policy: OrganizationPolicySchema.parse(row.policy) });
    }
    return layers;
  }

  /**
   * Replaces the stored policy under the same authorization used at the route.
   * @param user - Authenticated editor.
   * @param organizationId - Organization to change, or null for instance defaults.
   * @param policy - Full replacement.
   * @returns The current policy and affected projects.
   */
  async replace(
    user: Me,
    organizationId: string | null,
    policy: OrganizationPolicy,
  ): Promise<PolicySettings> {
    await this.db.transaction().execute(async (tx) => {
      if (organizationId === null) {
        requireAction(
          { instanceAdmin: user.admin === true, role: null },
          'instance.policies.manage',
        );
        await lockPolicyScope(tx, null, false);
        const saved = await tx
          .selectFrom('instance_policy_defaults')
          .select('policy')
          .executeTakeFirstOrThrow();
        this.requireTiers(policy, 'instance', [], OrganizationPolicySchema.parse(saved.policy));
        if (policy.teamApprovalsToMerge !== undefined) {
          throw apiError(400, 'Teams belong to an organization: set their approvals there', {
            code: 'team_policy_at_instance',
          });
        }
        await tx
          .updateTable('instance_policy_defaults')
          .set({ policy: JSON.stringify(policy) })
          .execute();
      } else {
        await lockPolicyScope(tx, organizationId, false);
        await lockOrganization(tx, organizationId);
        const actor = await organizationActor(tx, organizationId, user);
        requireAction(actor, 'organization.policies.manage');
        const instance = await this.layers(tx, null);
        const stored = await tx
          .selectFrom('organizations')
          .select('policy')
          .where('id', '=', organizationId)
          .executeTakeFirstOrThrow();
        this.requireTiers(
          policy,
          'organization',
          instance,
          OrganizationPolicySchema.parse(stored.policy),
        );
        let replacement = await this.ownTeams(
          tx,
          organizationId,
          policy,
          OrganizationPolicySchema.parse(stored.policy),
        );
        if (actor.role !== 'owner') {
          const saved = await tx
            .selectFrom('organizations')
            .select('policy')
            .where('id', '=', organizationId)
            .executeTakeFirstOrThrow();
          const before = OrganizationPolicySchema.parse(saved.policy).allowAnonymousArtifactLinks;
          if (
            policy.allowAnonymousArtifactLinks !== undefined &&
            policy.allowAnonymousArtifactLinks !== before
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
          .where('id', '=', organizationId)
          .execute();
      }
    });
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
   * @param organizationId - Organization to inspect, or null for all projects.
   * @returns Saved policy, inherited defaults and settings violations.
   */
  async settings(organizationId: string | null): Promise<PolicySettings> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        const layers = await this.layers(tx, organizationId);
        const defaults = layers[0]?.policy ?? {};
        const query = tx
          .selectFrom('projects')
          .select(['id', 'name', 'settings', 'organization_id'])
          .orderBy('name')
          .orderBy('id');
        const projects = await (
          organizationId === null ? query : query.where('organization_id', '=', organizationId)
        ).execute();
        const organizationPolicies =
          organizationId === null
            ? await tx.selectFrom('organizations').select(['id', 'policy']).execute()
            : [];
        const byOrganization = new Map(
          organizationPolicies.map(({ id, policy }) => [
            id,
            OrganizationPolicySchema.parse(policy),
          ]),
        );
        const affectedProjects = projects.flatMap(({ id, name, settings, organization_id }) => {
          const organization = byOrganization.get(organization_id);
          const applicable: PolicyLayers =
            organization === undefined
              ? layers
              : [...layers, { scope: 'organization', policy: organization }];
          const violations = projectPolicyViolations(
            applicable,
            ProjectSettingsSchema.parse(settings),
            this.config,
          );
          return violations.length === 0 ? [] : [{ id, name, violations }];
        });
        return {
          policy: layers.at(-1)?.policy ?? {},
          instanceDefaults: organizationId === null ? {} : defaults,
          sandboxResourceBounds: this.bounds(organizationId === null ? [] : layers.slice(0, 1)),
          affectedProjects,
        };
      });
  }

  /**
   * Refuses tier values above what the scope inherits.
   * @param policy - Policy being saved.
   * @param scope - Its scope.
   * @param inherited - Layers above it: none for the instance.
   * @param saved - Stored policy: an unchanged migrated approval maximum stays accepted.
   * @throws HttpException 400 naming each tier above its bound or approval maximum below the wake floor.
   */
  private requireTiers(
    policy: OrganizationPolicy,
    scope: 'instance' | 'organization',
    inherited: PolicyLayers,
    saved: OrganizationPolicy,
  ): void {
    const { ceiling, inherited: tiers } = this.bounds(inherited);
    const bounds =
      scope === 'instance'
        ? { default: ceiling, autoApproveMax: ceiling, approvalMax: ceiling }
        : tiers;
    const refusals = [
      ...sandboxApprovalMaxRefusals(policy.sandboxResources, saved.sandboxResources).map(
        ({ message }) => message,
      ),
      ...sandboxTierRefusals(policy.sandboxResources, scope, bounds),
    ];
    if (refusals.length > 0) {
      throw apiError(400, refusals.join(' '), { code: 'sandbox_resource_tier_above_bound' });
    }
  }

  /**
   * Reads the installation ceiling and the tiers a scope inherits.
   * @param inherited - Layers above the edited scope.
   * @returns Values shown next to the tier fields.
   */
  private bounds(inherited: PolicyLayers): SandboxResourceBounds {
    return {
      ceiling: this.config.sandbox.resourceMax,
      inherited: resolveSandboxTiers(inherited, undefined, this.config).tiers,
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
        'sessions.agent_execution_mode',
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
