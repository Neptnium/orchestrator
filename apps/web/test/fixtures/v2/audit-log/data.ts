import { AuditEventPageSchema, AuditEventSchema, type AuditEvent } from '@app/protocol';
import { account } from '../auth/account.ts';
import type { FixtureSample } from '../contracts.ts';
import { fixtureId, fixtureTime } from '../shared/ids.ts';

/*
 * Audit log samples (docs/protocol.md, "Audit log"): one event of each
 * actor kind and outcome, newest first, built through the protocol schema.
 * Addresses are documentation ranges; the account is the samples' own.
 */

/** The project the samples' events name. */
export const AUDIT_PROJECT_ID = fixtureId(80, 1);

/** The sandbox of the samples' runner. */
export const AUDIT_SANDBOX_ID = fixtureId(80, 2);

/** The session of the samples' runner. */
export const AUDIT_SESSION_ID = fixtureId(80, 3);

/** A user agent of the samples. */
export const AUDIT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_2) AppleWebKit/605.1.15 (KHTML, like Gecko)';

/**
 * Builds a sample event.
 *
 * @param n - Its id, and how many minutes after the fixtures' epoch it happened.
 * @param fields - Its other fields.
 * @returns The event, valid for {@link AuditEventSchema}.
 */
export function auditEvent(n: number, fields: Partial<AuditEvent>): AuditEvent {
  return AuditEventSchema.parse({
    id: String(n),
    occurredAt: fixtureTime(n),
    organizationId: null,
    actor: { kind: 'user', userId: account.id, label: account.email },
    action: 'auth.login',
    target: { kind: 'user', id: account.id },
    outcome: 'success',
    ip: '203.0.113.7',
    userAgent: AUDIT_USER_AGENT,
    metadata: {},
    ...fields,
  });
}

/** The samples, newest first. */
export const auditEvents: AuditEvent[] = [
  auditEvent(110, {
    action: 'environment.variable_set',
    target: { kind: 'project', id: AUDIT_PROJECT_ID },
    metadata: { name: 'GZCTF_TOKEN', created: true },
  }),
  auditEvent(100, {
    actor: { kind: 'runner', sandboxId: AUDIT_SANDBOX_ID, sessionId: AUDIT_SESSION_ID },
    action: 'agent_credential.issue',
    target: { kind: 'session', id: AUDIT_SESSION_ID },
    ip: '198.51.100.20',
    userAgent: null,
    metadata: { issued: true },
  }),
  auditEvent(90, {
    action: 'permission.deny',
    target: { kind: 'session', id: AUDIT_SESSION_ID },
    metadata: { requestId: 'p1', optionId: 'no' },
  }),
  auditEvent(80, {
    actor: { kind: 'anonymous' },
    action: 'runner.token_refused',
    target: { kind: 'sandbox', id: null },
    outcome: 'denied',
    ip: '198.51.100.99',
    userAgent: null,
    metadata: { scope: 'events', code: 'unauthorized', reason: 'unknown_token' },
  }),
  auditEvent(70, {
    action: 'project.settings_update',
    target: { kind: 'project', id: AUDIT_PROJECT_ID },
    outcome: 'failure',
    metadata: { sections: ['agents.worker'], status: 422 },
  }),
  auditEvent(60, {
    actor: { kind: 'system' },
    action: 'auth.password_reset',
    target: { kind: 'user', id: account.id },
    ip: null,
    userAgent: null,
    metadata: { email: account.email, revokedSessions: 2 },
  }),
  auditEvent(50, {
    actor: { kind: 'anonymous' },
    target: { kind: 'user', id: null },
    outcome: 'denied',
    metadata: { email: account.email, reason: 'invalid_credentials' },
  }),
];

/** The samples as one page, checked by the fixtures' test. */
export const auditLogSamples: FixtureSample[] = [
  {
    name: 'audit events',
    schema: AuditEventPageSchema,
    value: { events: auditEvents, nextCursor: null },
  },
];
