import { Controller, Get, Inject, NotFoundException, Param } from '@nestjs/common';
import { IdSchema, type Me, type SandboxSummary } from '@app/protocol';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { toSandboxSummary } from '../sessions/mappers.js';
import { SandboxesService } from './sandboxes.service.js';

/** Read-only sandbox API. */
@Controller('api/sandboxes')
export class SandboxesController {
  constructor(@Inject(SandboxesService) private readonly sandboxes: SandboxesService) {}

  /**
   * Reads a sandbox owned by the user.
   *
   * @param user - Authenticated user.
   * @param id - Sandbox id.
   * @returns The sandbox.
   * @throws NotFoundException when absent or not owned.
   */
  @Get(':id')
  async get(@CurrentUser() user: Me, @Param('id') id: string): Promise<SandboxSummary> {
    const sandbox = await this.sandboxes.find(parseInput(IdSchema, id));
    if (sandbox?.owner_id !== user.id) throw new NotFoundException('Sandbox not found');
    return toSandboxSummary(sandbox);
  }
}
