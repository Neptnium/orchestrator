import { Controller, Get, Header, Inject, Param } from '@nestjs/common';
import { IdSchema, type AgentJobs, type AgentJobsSummary, type Me } from '@app/protocol';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { AgentJobsService } from './agent-jobs.service.js';

/**
 * Read-only routes of the jobs page. The guard checks `organization.jobs.read`
 * on the organization; each row is further limited to what the caller can read.
 */
@Controller('api/organizations/:id/jobs')
export class AgentJobsController {
  constructor(@Inject(AgentJobsService) private readonly jobs: AgentJobsService) {}

  /**
   * Lists running turns, waiting sessions, queued prompts, automation runs and reviews.
   * @param user - Signed-in member.
   * @param id - Organization.
   * @returns The jobs, newest first within each group.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() user: Me, @Param('id') id: string): Promise<AgentJobs> {
    return this.jobs.list(user, parseInput(IdSchema, id));
  }

  /**
   * Counts running and waiting jobs for the sidebar badge.
   * @param user - Signed-in member.
   * @param id - Organization.
   * @returns The two counts.
   */
  @Get('summary')
  @Header('Cache-Control', 'no-store')
  summary(@CurrentUser() user: Me, @Param('id') id: string): Promise<AgentJobsSummary> {
    return this.jobs.summary(user, parseInput(IdSchema, id));
  }
}
