import {
  AUDIT_ERROR_HTTP_STATUS,
  AUDIT_EVENTS_PATH,
  AuditEventListQuerySchema,
  type AuditApiError,
  type AuditErrorCode,
  type AuditEvent,
  type AuditEventPage,
} from '@app/protocol';
import type { FixtureContribution, MockApiOptions, MockResponse } from '../contracts.ts';
import { error, json } from '../responses.ts';
import { auditEvents, auditLogSamples } from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** The events the server holds, newest first; the samples by default. */
    auditEvents?: AuditEvent[];
    /**
     * A server state: `missing` (no audit routes, a server from before
     * them), `forbidden` (not an admin), `error` (the list fails).
     */
    auditLogState?: 'missing' | 'forbidden' | 'error';
  }
}

/**
 * An audit route error answer (`AuditApiError`).
 *
 * @param code - The error code; its status comes from the protocol.
 * @param message - The message.
 * @returns The response.
 */
export function auditError(code: AuditErrorCode, message: string): MockResponse {
  const status = AUDIT_ERROR_HTTP_STATUS[code];
  const body: AuditApiError = { statusCode: status, error: 'Error', message, code };
  return json(status, body);
}

/**
 * Tells whether an event matches the list's filters, as the server reads them.
 *
 * @param event - The event.
 * @param query - The parsed query.
 * @returns True when every filter set matches.
 */
function matches(
  event: AuditEvent,
  query: ReturnType<typeof AuditEventListQuerySchema.parse>,
): boolean {
  const time = Date.parse(event.occurredAt);
  const actorId =
    event.actor.kind === 'user'
      ? event.actor.userId
      : event.actor.kind === 'runner'
        ? event.actor.sandboxId
        : null;
  return (
    (query.organizationId === undefined || event.organizationId === query.organizationId) &&
    (query.from === undefined || time >= Date.parse(query.from)) &&
    (query.to === undefined || time < Date.parse(query.to)) &&
    (query.actorKind === undefined || event.actor.kind === query.actorKind) &&
    (query.actorId === undefined || actorId === query.actorId) &&
    (query.action === undefined || query.action.some((action) => action === event.action)) &&
    (query.outcome === undefined || query.outcome.includes(event.outcome)) &&
    (query.targetKind === undefined || event.target.kind === query.targetKind) &&
    (query.targetId === undefined || event.target.id === query.targetId)
  );
}

/**
 * Answers the list from a scenario's events: filtered, then paged by id.
 *
 * @param search - The query string.
 * @param options - Mock state.
 * @returns The page, or a 400 for a query the server refuses.
 */
function list(search: URLSearchParams, options: Readonly<MockApiOptions>): MockResponse {
  const parsed = AuditEventListQuerySchema.safeParse(Object.fromEntries(search));
  if (!parsed.success) return error(400, 'Bad Request', parsed.error.message);
  const query = parsed.data;
  const cursor = query.cursor === undefined ? null : BigInt(query.cursor);
  const selected = (options.auditEvents ?? auditEvents)
    .filter((event) => matches(event, query))
    .filter((event) => cursor === null || BigInt(event.id) < cursor);
  const events = selected.slice(0, query.limit);
  const last = events.at(-1);
  const page: AuditEventPage = {
    events,
    nextCursor: selected.length > query.limit && last !== undefined ? last.id : null,
  };
  return json(200, page);
}

export default {
  samples: auditLogSamples,
  routes: [
    {
      method: 'GET',
      path: AUDIT_EVENTS_PATH,
      respond: (request, options) => {
        if (options.auditLogState === 'missing') {
          // NestJS's own 404 for an unknown route: no audit code.
          return error(404, 'Not Found', `Cannot GET ${AUDIT_EVENTS_PATH}`);
        }
        if (options.auditLogState === 'forbidden') {
          return auditError('admin_required', 'Only an admin reads the audit log');
        }
        if (options.auditLogState === 'error') {
          return error(500, 'Internal Server Error', 'Service temporarily unavailable');
        }
        return list(request.searchParams, options);
      },
    },
  ],
} satisfies FixtureContribution;
