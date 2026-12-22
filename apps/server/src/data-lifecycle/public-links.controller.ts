import { Body, Controller, Inject, Param, Put, Req } from '@nestjs/common';
import {
  IdSchema,
  type Me,
  PUBLIC_LINK_FIELDS,
  type PolicySettings,
  PublicLinksSchema,
  withPublicLinks,
} from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';

/**
 * The public link rules of an organization, edited on Settings › Data
 * ("Public links"): whether its artifacts may be shared with a link that
 * opens without signing in, one field of the organization's policy.
 *
 * @remarks
 * Changes that field only, in the transaction that reads the stored policy
 * (`OrganizationPoliciesService.replace` with a function), so a change made
 * meanwhile on another page is kept. The service refuses a change of this
 * field by anyone but an organization owner, as it does on the policy route.
 * Same permission, validation and audit action as the policy route.
 */
@Controller('api/organizations')
export class PublicLinksController {
  constructor(
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Replaces the public link rules of the organization's policy.
   *
   * @param id - Organization id.
   * @param user - Authenticated editor.
   * @param body - `PublicLinks`; left out, anonymous links are allowed.
   * @param request - HTTP request for the audit origin.
   * @returns The updated policy and the projects it blocks.
   * @throws HttpException 400 for an invalid body, 403 without
   *   `organization.policies.manage`, or
   *   `anonymous_artifact_policy_owner_required` for a change by someone who
   *   is not an organization owner.
   */
  @Put(':id/policies/public-links')
  update(
    @Param('id') id: string,
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<PolicySettings> {
    const organizationId = parseInput(IdSchema, id);
    const rules = parseInput(PublicLinksSchema, body);
    return this.audit.audited(
      {
        action: 'organization.policy_update',
        actor: userActor(user),
        target: { kind: 'organization', id: organizationId },
        organizationId,
        origin: this.audit.origin(request),
        metadata: { policyFields: [...PUBLIC_LINK_FIELDS] },
      },
      () => this.policies.replace(user, organizationId, (stored) => withPublicLinks(stored, rules)),
    );
  }
}
