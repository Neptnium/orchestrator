import { Controller, Get, Inject, NotFoundException, Param } from '@nestjs/common';
import { IdSchema, type SandboxSummary } from '@app/protocol';
import { parseInput } from '../common/validation.js';
import { toSandboxSummary } from '../sessions/mappers.js';
import { SandboxesService } from './sandboxes.service.js';

/** Read-only sandbox API. */
@Controller('api/sandboxes')
export class SandboxesController {
  constructor(@Inject(SandboxesService) private readonly sandboxes: SandboxesService) {}

  /**
   * Reads a sandbox the user can see through its session.
   *
   * @param id - Sandbox id.
   * @returns The sandbox.
   * @throws NotFoundException when absent or not owned.
   */
  @Get(':id')
  async get(@Param('id') id: string): Promise<SandboxSummary> {
    const sandbox = await this.sandboxes.find(parseInput(IdSchema, id));
    if (sandbox === undefined) throw new NotFoundException('Sandbox not found');
    return toSandboxSummary(sandbox);
  }
}
