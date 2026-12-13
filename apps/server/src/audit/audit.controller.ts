import { Controller, Get, Inject, Query, Req, Res } from '@nestjs/common';
import {
  AUDIT_CSV_COLUMNS,
  AUDIT_ERROR_HTTP_STATUS,
  type AuditErrorCode,
  type AuditEvent,
  type AuditEventFilter,
  AuditEventListQuerySchema,
  type AuditEventPage,
  type AuditExportFormat,
  AuditExportQuerySchema,
  type Me,
} from '@app/protocol';
import type { HttpException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { CurrentUser } from '../auth/auth.guard.js';
import { apiError } from '../common/api-error.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { parseInput } from '../common/validation.js';
import { DATABASE, type Db } from '../db/database.js';
import { selectedOrganization } from '../organizations/organization-access.js';
import { userActor } from './audit-record.js';
import { AuditService } from './audit.service.js';

/**
 * Builds the error of an audit route (`AuditApiError`).
 *
 * @param code - The error code; its status comes from the protocol.
 * @param message - Text for the admin.
 * @returns The exception to throw.
 */
export function auditError(code: AuditErrorCode, message: string): HttpException {
  return apiError(AUDIT_ERROR_HTTP_STATUS[code], message, { code });
}

/**
 * Fixes the organization filter for an authorized organization administrator.
 *
 * @param user - The logged-in account.
 * @param filter - Requested event filters.
 * @returns The effective audit filters.
 * @throws HttpException 403 `admin_required`.
 */
function scopedFilter(user: Me, filter: AuditEventFilter): AuditEventFilter {
  if (user.admin) return filter;
  const organizationId = selectedOrganization(user, filter.organizationId);
  if (organizationId === null)
    throw auditError('admin_required', 'An administrator must read the audit log');
  return { ...filter, organizationId };
}

/**
 * Quotes a CSV cell, and neutralises one a spreadsheet would run as a
 * formula (OWASP "CSV injection"): user agents and emails come from
 * whoever made the request.
 *
 * @param value - The cell's text, or null for an empty cell.
 * @returns The cell as written.
 */
export function csvCell(value: string | null): string {
  if (value === null) return '';
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) || text !== value ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * Writes one event as a CSV line, in the order of {@link AUDIT_CSV_COLUMNS}.
 *
 * @param event - The event.
 * @returns The line, with its CRLF ending.
 */
export function csvLine(event: AuditEvent): string {
  const { actor } = event;
  const cells: Record<(typeof AUDIT_CSV_COLUMNS)[number], string | null> = {
    id: event.id,
    occurred_at: event.occurredAt,
    organization_id: event.organizationId,
    actor_kind: actor.kind,
    actor_id:
      actor.kind === 'user' ? actor.userId : actor.kind === 'runner' ? actor.sandboxId : null,
    actor_label: actor.kind === 'user' ? actor.label : null,
    actor_session_id: actor.kind === 'runner' ? actor.sessionId : null,
    action: event.action,
    target_kind: event.target.kind,
    target_id: event.target.id,
    outcome: event.outcome,
    ip: event.ip,
    user_agent: event.userAgent,
    metadata: JSON.stringify(event.metadata),
  };
  return `${AUDIT_CSV_COLUMNS.map((column) => csvCell(cells[column])).join(',')}\r\n`;
}

/**
 * The audit log's admin routes (docs/protocol.md, "Audit log"): the list,
 * with filters and a cursor, and the export as CSV or JSON lines.
 *
 * @remarks
 * Admin only: any other account gets 403 `admin_required`. Answers carry
 * `Cache-Control: no-store`. An export is recorded before its first byte
 * (`audit.export`, with its format and filters) and refused with 503
 * `unavailable` when that record cannot be written.
 */
@Controller('api/audit')
export class AuditController {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(DATABASE) private readonly db: Db,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('audit');
  }

  /**
   * Lists events, newest first.
   *
   * @param user - Authenticated user; must be the admin.
   * @param query - `AuditEventListQuery`.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns `AuditEventPage`.
   * @throws HttpException 403 `admin_required`, 400 for an invalid query.
   */
  @Get('events')
  async list(
    @CurrentUser() user: Me,
    @Query() query: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuditEventPage> {
    response.setHeader('Cache-Control', 'no-store');
    const { limit, cursor, ...filter } = parseInput(AuditEventListQuerySchema, query);
    return this.audit.list(scopedFilter(user, filter), limit, cursor);
  }

  /**
   * Exports every event that matches the filters, newest first, as a file.
   *
   * @param user - Authenticated user; must be the admin.
   * @param query - `AuditExportQuery`.
   * @param request - The request, for the export's own audit event.
   * @param response - Receives the file, streamed.
   * @throws HttpException 403 `admin_required`, 400 for an invalid query,
   *   503 `unavailable` when the export cannot be recorded.
   */
  @Get('events/export')
  async export(
    @CurrentUser() user: Me,
    @Query() query: unknown,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    const { format, ...input } = parseInput(AuditExportQuerySchema, query);
    const filter = scopedFilter(user, input);
    try {
      await this.audit.recordIn(this.db, {
        action: 'audit.export',
        actor: userActor(user),
        target: { kind: 'audit_log', id: null },
        ...(filter.organizationId === undefined ? {} : { organizationId: filter.organizationId }),
        outcome: 'success',
        origin: this.audit.origin(request),
        metadata: { format, ...filterMetadata(filter) },
      });
    } catch (error) {
      this.logger.error('audit export refused: it could not be recorded', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw auditError('unavailable', 'The export could not be recorded: try again later');
    }
    const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
    response.status(200);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Type', contentType(format));
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="audit-log-${stamp}.${format}"`,
    );
    try {
      if (format === 'csv') await write(response, `${AUDIT_CSV_COLUMNS.join(',')}\r\n`);
      for await (const events of this.audit.exportBatches(filter)) {
        if (response.destroyed) return;
        const text = events
          .map((event) => (format === 'csv' ? csvLine(event) : `${JSON.stringify(event)}\n`))
          .join('');
        await write(response, text);
      }
      response.end();
    } catch (error) {
      this.logger.error('audit export failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      // The status line is gone: cutting the stream is the only way to say so.
      response.destroy();
    }
  }
}

/**
 * The MIME type of an export format.
 *
 * @param format - The format.
 * @returns Its `Content-Type`.
 */
function contentType(format: AuditExportFormat): string {
  return format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8';
}

/**
 * The filters of an export, as its event's metadata.
 *
 * @param filter - The filters.
 * @returns The defined ones.
 */
function filterMetadata(filter: AuditEventFilter): Record<string, unknown> {
  const entries = Object.entries(filter) as [string, unknown][];
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined));
}

/**
 * Writes to a response, waiting while its buffer is full.
 *
 * @param response - The response.
 * @param text - What to write.
 * @throws Error when the client went away while waiting.
 */
async function write(response: Response, text: string): Promise<void> {
  if (response.write(text)) return;
  await new Promise<void>((resolve, reject) => {
    const settle = (): void => {
      response.off('drain', onDrain);
      response.off('close', onClose);
    };
    const onDrain = (): void => {
      settle();
      resolve();
    };
    const onClose = (): void => {
      settle();
      reject(new Error('The client closed the export'));
    };
    response.on('drain', onDrain);
    response.on('close', onClose);
  });
}
