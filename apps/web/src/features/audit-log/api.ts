import {
  AUDIT_EVENTS_PATH,
  AUDIT_EXPORT_PATH,
  AuditApiErrorSchema,
  AuditEventPageSchema,
  auditFilterSearch,
  type AuditEventFilter,
  type AuditEventPage,
  type AuditExportFormat,
} from '@app/protocol';
import { ApiRequestError, apiJson } from '../../lib/http';

/*
 * The audit log routes of the REST API (docs/protocol.md, "Audit log"), for
 * admins. The export is a plain link the browser downloads: the login
 * cookie goes with it, and the file never passes through the page.
 */

/** Events per page of the table. */
export const AUDIT_TABLE_PAGE_SIZE = 50;

/**
 * `GET /api/audit/events`: a page of events, newest first.
 *
 * @param filter - The filters.
 * @param cursor - The previous page's `nextCursor`, for older events.
 * @param signal - Cancels the request.
 * @returns The page.
 * @throws ApiRequestError: 403 `admin_required`, 404 from a server without
 *   the audit log, 400 for filters it refuses.
 */
export function fetchAuditEvents(
  filter: Partial<AuditEventFilter>,
  cursor?: string,
  signal?: AbortSignal,
): Promise<AuditEventPage> {
  const search = auditFilterSearch(filter);
  search.set('limit', String(AUDIT_TABLE_PAGE_SIZE));
  if (cursor !== undefined) search.set('cursor', cursor);
  return apiJson(
    'GET',
    `${AUDIT_EVENTS_PATH}?${search.toString()}`,
    AuditEventPageSchema,
    undefined,
    signal,
  );
}

/**
 * The address of an export of the filtered events.
 *
 * @param filter - The filters.
 * @param format - CSV or JSON lines.
 * @returns `GET /api/audit/events/export?…`, relative to the app.
 */
export function auditExportUrl(
  filter: Partial<AuditEventFilter>,
  format: AuditExportFormat,
): string {
  const search = auditFilterSearch(filter);
  search.set('format', format);
  return `${AUDIT_EXPORT_PATH}?${search.toString()}`;
}

/**
 * Tells whether the account may not read the audit log.
 *
 * @param error - Any thrown value.
 * @returns True for a 403.
 */
export function isAuditAdminRequired(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 403;
}

/**
 * Tells whether the server has no audit log: an older server answers its
 * own 404, without an audit error code.
 *
 * @param error - Any thrown value.
 * @returns True for such a 404 (or a 501).
 */
export function isMissingAuditRoute(error: unknown): boolean {
  if (!(error instanceof ApiRequestError)) return false;
  return (
    error.status === 501 ||
    (error.status === 404 && !AuditApiErrorSchema.safeParse(error.body).success)
  );
}

/** What the page says to an account that is not an admin. */
export const AUDIT_ADMIN_REQUIRED_TEXT =
  'Audit log access requires an organization admin or instance administrator.';

/** What the page says on a server without the audit log. */
export const AUDIT_MISSING_TEXT = 'This server does not keep an audit log yet.';
