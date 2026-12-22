import { Body, Controller, Inject, Param, Put, Req } from '@nestjs/common';
import {
  AGENT_RULE_FIELDS,
  AgentRulesSchema,
  IdSchema,
  type Me,
  type PolicySettings,
  withAgentRules,
} from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';

/**
 * What may run in an organization's sessions, edited on Settings › Agents
 * and models ("What may run"): the allowed agents, the allowed models and
 * the maximum approval mode, three fields of the organization's policy.
 *
 * @remarks
 * The policy route takes a whole policy, so a page that edits a few fields
 * through it writes back the others as it last read them, and undoes what
 * another administrator saved meanwhile. This route changes these three
 * fields only, in the transaction that reads the stored policy
 * (`OrganizationPoliciesService.replace` with a function). Same permission,
 * validation and audit action as the policy route; the enforcement reads the
 * same stored fields.
 */
@Controller('api/organizations')
export class AgentRulesController {
  constructor(
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Replaces what may run in the organization's policy.
   *
   * @param id - Organization id.
   * @param user - Authenticated editor.
   * @param body - `AgentRules`; a field left out is removed (no limit).
   * @param request - HTTP request for the audit origin.
   * @returns The updated policy and the projects it blocks.
   * @throws HttpException 400 for an invalid body, 403 without
   *   `organization.policies.manage`.
   */
  @Put(':id/policies/agents')
  update(
    @Param('id') id: string,
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<PolicySettings> {
    const organizationId = parseInput(IdSchema, id);
    const rules = parseInput(AgentRulesSchema, body);
    return this.audit.audited(
      {
        action: 'organization.policy_update',
        actor: userActor(user),
        target: { kind: 'organization', id: organizationId },
        organizationId,
        origin: this.audit.origin(request),
        metadata: { policyFields: [...AGENT_RULE_FIELDS] },
      },
      () => this.policies.replace(user, organizationId, (stored) => withAgentRules(stored, rules)),
    );
  }
}
