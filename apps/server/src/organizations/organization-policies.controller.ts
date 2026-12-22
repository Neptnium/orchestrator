import { Body, Controller, Get, Inject, Param, Put, Req } from '@nestjs/common';
import { IdSchema, OrganizationPolicySchema, type Me, type PolicySettings } from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { OrganizationPoliciesService } from './organization-policies.service.js';

/** Policy settings for organizations and installation administrators. */
@Controller('api')
export class OrganizationPoliciesController {
  constructor(
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Lists organization policies, inherited defaults and affected projects.
   * @param id - Organization id.
   * @returns Policy settings and violations.
   */
  @Get('organizations/:id/policies')
  organization(@Param('id') id: string): Promise<PolicySettings> {
    return this.policies.settings(parseInput(IdSchema, id));
  }

  /**
   * Replaces the organization's policies.
   * @param id - Organization id.
   * @param user - Authenticated editor.
   * @param body - Full replacement.
   * @param request - HTTP request for audit origin.
   * @returns Updated policies and violations.
   */
  @Put('organizations/:id/policies')
  updateOrganization(
    @Param('id') id: string,
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<PolicySettings> {
    const organizationId = parseInput(IdSchema, id);
    const policy = parseInput(OrganizationPolicySchema, body);
    return this.audit.audited(
      {
        action: 'organization.policy_update',
        actor: userActor(user),
        target: { kind: 'organization', id: organizationId },
        organizationId,
        origin: this.audit.origin(request),
        metadata: { policyFields: Object.keys(policy) },
      },
      () => this.policies.replace(user, organizationId, policy),
    );
  }

  /**
   * Former instance defaults route, kept as an alias for one release: it
   * answers with the organization's policy, the one layer left.
   * @returns Policy settings and violations.
   */
  @Get('settings/policy-defaults')
  defaults(): Promise<PolicySettings> {
    return this.policies.settings(null);
  }

  /**
   * Former instance defaults route, kept as an alias for one release: an
   * instance administrator replaces the organization's policy. The audit
   * event keeps the action of this route, so its use stays visible.
   * @param user - Authenticated editor.
   * @param body - Full replacement.
   * @param request - HTTP request for audit origin.
   * @returns Updated defaults and violations.
   */
  @Put('settings/policy-defaults')
  updateDefaults(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<PolicySettings> {
    const policy = parseInput(OrganizationPolicySchema, body);
    return this.audit.audited(
      {
        action: 'instance.policy_defaults_update',
        actor: userActor(user),
        target: { kind: 'instance', id: null },
        organizationId: null,
        origin: this.audit.origin(request),
        metadata: { policyFields: Object.keys(policy), appliedTo: 'organization' },
      },
      () => this.policies.replace(user, null, policy),
    );
  }
}
