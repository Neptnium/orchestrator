import {
  AuditActionSchema,
  AuditActorKindSchema,
  AuditOutcomeSchema,
  AuditTargetKindSchema,
  IdSchema,
  MAX_AUDIT_TARGET_ID_LENGTH,
  type AuditAction,
  type AuditActorKind,
  type AuditEventFilter,
  type AuditOutcome,
  type AuditTargetKind,
} from '@app/protocol';

/*
 * The page's filters live in its URL, so a filtered view can be reloaded
 * and shared. Dates are local calendar days (`YYYY-MM-DD`, what a date
 * input gives); the API gets the instants they start and end at.
 */

/** Something that checks a value: a protocol schema, or a small check of this file. */
interface Check<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

/** A calendar day (`YYYY-MM-DD`) that exists, as a date input gives it. */
const DaySchema: Check<string> = {
  safeParse(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return { success: false };
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value)
      ? { success: true, data: value }
      : { success: false };
  },
};

/** A target id: any short text (a project, a connection, a variable's project). */
const TargetIdSchema: Check<string> = {
  safeParse(value) {
    return typeof value === 'string' &&
      value.length > 0 &&
      value.length <= MAX_AUDIT_TARGET_ID_LENGTH
      ? { success: true, data: value }
      : { success: false };
  },
};

/** The filters of the page, as its URL holds them. Every key is present, undefined when unset. */
export interface AuditLogSearch {
  /** First day shown, inclusive. */
  from: string | undefined;
  /** Last day shown, inclusive. */
  to: string | undefined;
  /** One action. */
  action: AuditAction | undefined;
  /** One outcome. */
  outcome: AuditOutcome | undefined;
  /** One kind of actor. */
  actorKind: AuditActorKind | undefined;
  /** One actor: a user's id or a runner's sandbox id. */
  actorId: string | undefined;
  /** The kind of the target below. */
  targetKind: AuditTargetKind | undefined;
  /** One target. */
  targetId: string | undefined;
}

/**
 * Reads one search value with a schema, leniently.
 *
 * @param schema - The schema.
 * @param value - The raw value.
 * @returns The value, or undefined when absent or invalid.
 */
function lenient<T>(schema: Check<T>, value: unknown): T | undefined {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Reads the page's filters from its URL: a value this client does not
 * accept reads as absent.
 *
 * @remarks
 * Every key is returned, `undefined` when unset: the router lays a route's
 * validated search over its parents' raw search, so a key left out would
 * come back with its raw value.
 *
 * @param search - Raw search params.
 * @returns The filters.
 */
export function validateAuditLogSearch(search: Record<string, unknown>): AuditLogSearch {
  const targetKind = lenient(AuditTargetKindSchema, search.targetKind);
  return {
    from: lenient(DaySchema, search.from),
    to: lenient(DaySchema, search.to),
    action: lenient(AuditActionSchema, search.action),
    outcome: lenient(AuditOutcomeSchema, search.outcome),
    actorKind: lenient(AuditActorKindSchema, search.actorKind),
    actorId: lenient(IdSchema, search.actorId),
    targetKind,
    targetId: targetKind === undefined ? undefined : lenient(TargetIdSchema, search.targetId),
  };
}

/**
 * The instant a local calendar day starts.
 *
 * @param day - `YYYY-MM-DD`.
 * @param offsetDays - Days to add (1: the next day's start).
 * @returns The ISO timestamp.
 */
function dayStart(day: string, offsetDays = 0): string {
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number);
  return new Date(year, month - 1, date + offsetDays).toISOString();
}

/**
 * Tells whether the date range is reversed (its last day before its first).
 *
 * @param search - The page's filters.
 * @returns True when both days are set and `to` is before `from`.
 */
export function isReversedRange(search: Pick<AuditLogSearch, 'from' | 'to'>): boolean {
  return search.from !== undefined && search.to !== undefined && search.to < search.from;
}

/**
 * The API filters of the page's filters: days become the instants they
 * start and end at (the last day inclusive); a reversed range drops its end.
 *
 * @param search - The page's filters.
 * @returns The filters for the list and the export.
 */
export function auditFilterOf(search: AuditLogSearch): Partial<AuditEventFilter> {
  const reversed = isReversedRange(search);
  return {
    from: search.from === undefined ? undefined : dayStart(search.from),
    to: search.to === undefined || reversed ? undefined : dayStart(search.to, 1),
    action: search.action === undefined ? undefined : [search.action],
    outcome: search.outcome === undefined ? undefined : [search.outcome],
    actorKind: search.actorKind,
    actorId: search.actorId,
    targetKind: search.targetKind,
    targetId: search.targetKind === undefined ? undefined : search.targetId,
  };
}

/** No filter at all. */
export const NO_AUDIT_FILTERS: AuditLogSearch = {
  from: undefined,
  to: undefined,
  action: undefined,
  outcome: undefined,
  actorKind: undefined,
  actorId: undefined,
  targetKind: undefined,
  targetId: undefined,
};

/**
 * Tells whether any filter is set.
 *
 * @param search - The page's filters.
 * @returns True when one is.
 */
export function hasAuditFilters(search: AuditLogSearch): boolean {
  return Object.values(search).some((value) => value !== undefined);
}
