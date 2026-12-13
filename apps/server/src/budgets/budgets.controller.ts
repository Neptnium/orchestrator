import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import {
  BudgetScopeSchema,
  type BudgetUsage,
  BudgetUsageQuerySchema,
  type Me,
  UpdateBudgetSchema,
} from '@app/protocol';
import type { Request } from 'express';
import { csvCell } from '../audit/audit.controller.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { BudgetsService } from './budgets.service.js';

/** Organization-scoped reporting and budget settings. */
@Controller('api/organizations/:id/usage')
export class BudgetsController {
  constructor(
    @Inject(BudgetsService) private readonly budgets: BudgetsService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Reads the organization usage report and its editable targets.
   * @param user - Authenticated administrator.
   * @param id - Organization.
   * @param query - Month and granularity.
   * @returns Consumption and limits.
   */
  @Get()
  @Header('Cache-Control', 'private, no-store')
  report(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query() query: unknown,
  ): Promise<BudgetUsage> {
    return this.budgets.report(user, id, parseInput(BudgetUsageQuerySchema, query));
  }

  /**
   * Exports the same organization report to CSV.
   * @param user - Authenticated administrator.
   * @param id - Organization.
   * @param query - Month and granularity.
   * @returns Spreadsheet-safe CSV.
   */
  @Get('export')
  @Header('Cache-Control', 'private, no-store')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="usage.csv"')
  async export(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query() query: unknown,
  ): Promise<string> {
    const { rows } = await this.budgets.report(user, id, parseInput(BudgetUsageQuerySchema, query));
    const header =
      'date,scope,id,label,input_tokens,output_tokens,turns,gateway_requests,estimated_usd';
    return [
      header,
      ...rows.map((row) =>
        [
          row.date,
          row.scope,
          row.id,
          row.label,
          row.inputTokens,
          row.outputTokens,
          row.turns,
          row.requests,
          row.estimatedUsd,
        ]
          .map(csvCell)
          .join(','),
      ),
      '',
    ].join('\r\n');
  }

  /**
   * Replaces one organization, project or member's limits.
   * @param user - Authenticated administrator.
   * @param id - Organization.
   * @param scope - Target category.
   * @param scopeId - Target identifier.
   * @param body - Replacement limits.
   * @param request - HTTP request for audit origin.
   */
  @Put('limits/:scope/:scopeId')
  @HttpCode(204)
  async update(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('scope') scope: string,
    @Param('scopeId') scopeId: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<void> {
    await this.budgets.update(
      user,
      id,
      parseInput(BudgetScopeSchema, scope),
      scopeId,
      parseInput(UpdateBudgetSchema, body),
      this.audit.origin(request),
    );
  }
}
