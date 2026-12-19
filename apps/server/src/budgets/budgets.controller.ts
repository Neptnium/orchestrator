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
  type UsageInsights,
  UsageInsightsQuerySchema,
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
   * @param query - Month, granularity, grouping and filters.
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
   * Reads the organization usage insights: totals, chart, breakdowns and limits.
   * @param user - Authenticated administrator.
   * @param id - Organization.
   * @param query - Range, stacking and filters.
   * @returns The insights.
   */
  @Get('insights')
  @Header('Cache-Control', 'private, no-store')
  insights(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query() query: unknown,
  ): Promise<UsageInsights> {
    return this.budgets.insights(user, id, parseInput(UsageInsightsQuerySchema, query));
  }

  /**
   * Exports the same organization report to CSV, in the requested grouping and filters.
   * @param user - Authenticated administrator.
   * @param id - Organization.
   * @param query - Month, granularity, grouping and filters.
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
    // The CSV has no filter menus: skip the choices, so an unfiltered scope
    // export reads only the rollups.
    const report = await this.budgets.report(user, id, parseInput(BudgetUsageQuerySchema, query), {
      facets: false,
    });
    return usageCsv(report);
  }

  /**
   * Replaces one organization, project, member or agent account's limits.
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

/**
 * Renders a usage report's rows as spreadsheet-safe CSV.
 *
 * @remarks
 * The `scope` grouping keeps the columns this export always had. The `model`
 * and `account` groupings list the model, or the account's ID, label, agent
 * and provider, before the same counters.
 *
 * @param report - The report, already filtered and grouped.
 * @returns CSV text with CRLF line endings and a trailing line break.
 */
export function usageCsv(report: BudgetUsage): string {
  const counters = 'input_tokens,output_tokens,turns,gateway_requests,estimated_usd';
  const lines =
    report.groupBy === 'scope'
      ? [
          `date,scope,id,label,${counters}`,
          ...report.rows.map((row) => [row.date, row.scope, row.id, row.label, ...counts(row)]),
        ]
      : report.groupBy === 'model'
        ? [
            `date,model,${counters}`,
            ...report.breakdown.map((row) => [row.date, row.model, ...counts(row)]),
          ]
        : [
            `date,account_id,label,agent,provider,${counters}`,
            ...report.breakdown.map((row) => [
              row.date,
              row.accountId,
              row.label,
              row.driver,
              row.provider,
              ...counts(row),
            ]),
          ];
  return [
    ...lines.map((line) => (typeof line === 'string' ? line : line.map(csvCell).join(','))),
    '',
  ].join('\r\n');
}

function counts(row: BudgetUsage['rows'][number] | BudgetUsage['breakdown'][number]) {
  return [row.inputTokens, row.outputTokens, row.turns, row.requests, row.estimatedUsd];
}
