import { Controller, Get, Header, HttpCode, Inject, Post } from '@nestjs/common';
import type { Me, OnboardingReadiness } from '@app/protocol';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { organizationError, selectedOrganization } from '../organizations/organization-access.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { DefaultBranchResolver } from '../projects/default-branch.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import { readOnboarding } from './readiness.js';

/** The signed-in user's live onboarding readiness and dismissal preference. */
@Controller('api/onboarding')
export class OnboardingController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SourceControlRegistry) private readonly sourceControl: SourceControlRegistry,
    @Inject(DefaultBranchResolver) private readonly branches: DefaultBranchResolver,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
  ) {}

  /**
   * Reads current first-task readiness.
   * @param user - Signed-in user and current organization.
   * @returns The dismissal flag and, while onboarding is active, the four readiness steps.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  readiness(@CurrentUser() user: Me): Promise<OnboardingReadiness> {
    return readOnboarding(
      this.db,
      this.config,
      this.sourceControl,
      this.branches,
      this.policies,
      user,
    );
  }

  /**
   * Saves a dismissal for this user and organization. Repeated requests keep the first timestamp.
   * @param user - Signed-in user and current organization.
   * @returns The saved dismissal flag.
   * @throws HttpException when the caller has no organization in scope.
   */
  @Post('dismiss')
  @HttpCode(200)
  @BodylessMutation()
  async dismiss(@CurrentUser() user: Me): Promise<{ dismissed: true }> {
    const organizationId = selectedOrganization(user);
    if (organizationId === null) throw organizationError('not_found');
    await this.db
      .insertInto('user_onboarding')
      .values({ user_id: user.id, organization_id: organizationId })
      .onConflict((conflict) => conflict.columns(['user_id', 'organization_id']).doNothing())
      .execute();
    return { dismissed: true };
  }
}
