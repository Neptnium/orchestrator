import { Body, Controller, Inject, Param, Put, Req } from '@nestjs/common';
import {
  IdSchema,
  MERGE_RULE_FIELDS,
  MergeRulesSchema,
  type Me,
  type PolicySettings,
  withMergeRules,
} from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';

/**
 * The merge rules of an organization, edited on the Source control settings
 * page: three fields of the organization's policy.
 *
 * @remarks
 * The policy route takes a whole policy, so a page that edits a few fields
 * through it writes back the others as it last read them, and undoes what
 * another administrator saved meanwhile. This route changes the merge rules
 * only, in the transaction that reads the stored policy
 * (`OrganizationPoliciesService.replace` with a function).
 */
@Controller('api')
export class MergeRulesController {
  constructor(
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Replaces the merge rules of the organization's policy.
   *
   * @param id - Organization id.
   * @param user - Authenticated editor.
   * @param body - The merge rules; a field left out is removed.
   * @param request - HTTP request for audit origin.
   * @returns The updated policy and the projects it affects.
   * @throws HttpException 400 for an invalid body or a team that is not the
   *   organization's, 403 without `organization.policies.manage`.
   */
  @Put('organizations/:id/merge-rules')
  update(
    @Param('id') id: string,
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<PolicySettings> {
    const organizationId = parseInput(IdSchema, id);
    const rules = parseInput(MergeRulesSchema, body);
    return this.audit.audited(
      {
        action: 'organization.policy_update',
        actor: userActor(user),
        target: { kind: 'organization', id: organizationId },
        organizationId,
        origin: this.audit.origin(request),
        metadata: { policyFields: [...MERGE_RULE_FIELDS] },
      },
      () => this.policies.replace(user, organizationId, (stored) => withMergeRules(stored, rules)),
    );
  }
}
