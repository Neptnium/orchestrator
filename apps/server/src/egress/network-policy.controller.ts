import { Body, Controller, Inject, Param, Put, Req } from '@nestjs/common';
import {
  IdSchema,
  type Me,
  type OrganizationPolicy,
  type PolicySettings,
  type UpdateNetworkPolicy,
  UpdateNetworkPolicySchema,
} from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';

/** The policy fields Settings › Network edits, in the order the audit event lists them. */
const NETWORK_POLICY_FIELDS = [
  'requireRestrictedEgress',
  'allowedExtraHosts',
  'allowedMcpServers',
] as const;

/**
 * Writes the network rules into a stored policy, leaving every other field
 * as it is.
 *
 * @remarks
 * `false` and `null` remove their field: no requirement, no limit.
 * `allowedExtraHosts: []` (projects cannot add their own hosts) is stored as
 * it is; `null` or a pattern list leaves the field out.
 *
 * @param stored - The policy as the transaction read it.
 * @param rules - The three network rules.
 * @returns The policy to store.
 */
export function withNetworkRules(
  stored: OrganizationPolicy,
  rules: UpdateNetworkPolicy,
): OrganizationPolicy {
  const {
    requireRestrictedEgress: _restricted,
    allowedExtraHosts: _hosts,
    allowedMcpServers: _mcp,
    ...rest
  } = stored;
  return {
    ...rest,
    ...(rules.requireRestrictedEgress ? { requireRestrictedEgress: true } : {}),
    ...(rules.allowedExtraHosts?.length === 0 ? { allowedExtraHosts: [] } : {}),
    ...(rules.allowedMcpServers === null ? {} : { allowedMcpServers: rules.allowedMcpServers }),
  };
}

/**
 * Changes only the network rules of an organization's policy:
 * `PUT /api/organizations/:id/policies/network` (Settings › Network,
 * "Project rules").
 *
 * @remarks
 * The full replacement route would write back whatever the page read,
 * undoing a change made meanwhile on another page. This route merges the
 * three fields into the stored policy inside the policy service's
 * transaction and locks (`OrganizationPoliciesService.replace` with an
 * updater). Same permission and audit action as the full route.
 */
@Controller('api/organizations')
export class NetworkPolicyController {
  constructor(
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Writes the network rules into the organization's policy.
   *
   * @param id - Organization id.
   * @param user - Authenticated editor.
   * @param body - `UpdateNetworkPolicy`.
   * @param request - HTTP request for the audit origin.
   * @returns The policy and the projects it blocks.
   * @throws BadRequestException for a body that is not an update.
   */
  @Put(':id/policies/network')
  update(
    @Param('id') id: string,
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<PolicySettings> {
    const organizationId = parseInput(IdSchema, id);
    const rules = parseInput(UpdateNetworkPolicySchema, body);
    return this.audit.audited(
      {
        action: 'organization.policy_update',
        actor: userActor(user),
        target: { kind: 'organization', id: organizationId },
        organizationId,
        origin: this.audit.origin(request),
        metadata: { policyFields: [...NETWORK_POLICY_FIELDS] },
      },
      () =>
        this.policies.replace(user, organizationId, (stored) => withNetworkRules(stored, rules)),
    );
  }
}
