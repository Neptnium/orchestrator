import { describe, expect, it } from 'vitest';
import {
  AUDIT_ACTIONS,
  AUDIT_ERROR_CODES,
  AUDIT_ERROR_HTTP_STATUS,
  AuditEventListQuerySchema,
  AuditEventPageSchema,
  AuditEventSchema,
  AuditExportQuerySchema,
  auditFilterSearch,
  AuditMetadataSchema,
  isSecretAuditMetadataKey,
  MAX_AUDIT_METADATA_KEYS,
  MAX_AUDIT_PAGE_SIZE,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const TS = '2026-12-12T09:00:00.000Z';

/** A valid event, with fields to change. */
function event(overrides: Record<string, unknown> = {}) {
  return {
    id: '42',
    occurredAt: TS,
    organizationId: null,
    actor: { kind: 'user', userId: ID, label: 'you@example.com' },
    action: 'environment.variable_set',
    target: { kind: 'project', id: ID },
    outcome: 'success',
    ip: '127.0.0.1',
    userAgent: 'Mozilla/5.0',
    metadata: { name: 'GZCTF_TOKEN', created: true },
    ...overrides,
  };
}

describe('audit events', () => {
  it('accept every actor kind', () => {
    for (const actor of [
      { kind: 'user', userId: ID, label: null },
      { kind: 'system' },
      { kind: 'runner', sandboxId: ID, sessionId: null },
      { kind: 'runner', sandboxId: null, sessionId: null },
      { kind: 'anonymous' },
    ]) {
      expect(AuditEventSchema.safeParse(event({ actor })).success).toBe(true);
    }
  });

  it("keep a newer server's actions and target kinds, and refuse an unknown outcome", () => {
    expect(AuditEventSchema.safeParse(event({ action: 'auth.unknown' })).success).toBe(true);
    expect(
      AuditEventSchema.safeParse(event({ target: { kind: 'planet', id: null } })).success,
    ).toBe(true);
    expect(AuditEventSchema.safeParse(event({ action: '' })).success).toBe(false);
    expect(AuditEventSchema.safeParse(event({ outcome: 'maybe' })).success).toBe(false);
  });

  it("refuse an id that is not a positive integer within Postgres's bigint", () => {
    expect(AuditEventSchema.safeParse(event({ id: '9223372036854775807' })).success).toBe(true);
    for (const id of ['0', '-1', '1.5', 'abc', '', '9223372036854775808', '9999999999999999999']) {
      expect(AuditEventSchema.safeParse(event({ id })).success).toBe(false);
    }
  });

  it('keep metadata flat and bounded', () => {
    expect(AuditMetadataSchema.safeParse({ names: ['A', 'B'], count: 2 }).success).toBe(true);
    expect(AuditMetadataSchema.safeParse({ nested: { a: 1 } }).success).toBe(false);
    const many = Object.fromEntries(
      Array.from({ length: MAX_AUDIT_METADATA_KEYS + 1 }, (_, index) => [`k${String(index)}`, 1]),
    );
    expect(AuditMetadataSchema.safeParse(many).success).toBe(false);
  });

  it('list each action once', () => {
    expect(new Set(AUDIT_ACTIONS).size).toBe(AUDIT_ACTIONS.length);
  });

  it('give each error code a status', () => {
    for (const code of AUDIT_ERROR_CODES) expect(AUDIT_ERROR_HTTP_STATUS[code]).toBeGreaterThan(0);
  });

  it('page newest first with a cursor', () => {
    expect(AuditEventPageSchema.parse({ events: [event()], nextCursor: '41' }).nextCursor).toBe(
      '41',
    );
  });
});

describe('secret metadata keys', () => {
  it('catch credential names', () => {
    for (const key of [
      'password',
      'newPassword',
      'token',
      'runnerToken',
      'secret',
      'clientSecret',
      'privateKey',
      'credential',
      'value',
      'values',
      'cookie',
      'Authorization',
    ]) {
      expect(isSecretAuditMetadataKey(key)).toBe(true);
    }
  });

  it('let names and codes through', () => {
    for (const key of ['name', 'names', 'fields', 'reason', 'scope', 'decision', 'email']) {
      expect(isSecretAuditMetadataKey(key)).toBe(false);
    }
  });
});

describe('audit list query', () => {
  it('defaults the page size and reads lists', () => {
    const query = AuditEventListQuerySchema.parse({
      action: 'auth.login,auth.logout',
      outcome: ['denied'],
    });
    expect(query).toMatchObject({
      limit: 50,
      action: ['auth.login', 'auth.logout'],
      outcome: ['denied'],
    });
  });

  it('treat empty fields as absent', () => {
    expect(
      AuditEventListQuerySchema.parse({ from: '', action: '', cursor: '', limit: '' }),
    ).toEqual({ limit: 50 });
  });

  it('refuse a target id without its kind, and a reversed range', () => {
    expect(AuditEventListQuerySchema.safeParse({ targetId: ID }).success).toBe(false);
    expect(AuditEventListQuerySchema.safeParse({ from: TS, to: TS }).success).toBe(false);
    expect(
      AuditEventListQuerySchema.safeParse({ limit: String(MAX_AUDIT_PAGE_SIZE + 1) }).success,
    ).toBe(false);
  });

  it('round-trips through the query string', () => {
    const search = auditFilterSearch({
      from: TS,
      action: ['auth.login', 'auth.setup'],
      targetKind: 'project',
      targetId: ID,
      outcome: [],
    });
    expect(search.toString()).toBe(
      `from=${encodeURIComponent(TS)}&action=auth.login%2Cauth.setup&targetKind=project&targetId=${ID}`,
    );
    expect(AuditEventListQuerySchema.parse(Object.fromEntries(search))).toMatchObject({
      action: ['auth.login', 'auth.setup'],
      targetKind: 'project',
    });
  });

  it('need a known export format', () => {
    expect(AuditExportQuerySchema.safeParse({ format: 'jsonl' }).success).toBe(true);
    expect(AuditExportQuerySchema.safeParse({ format: 'xml' }).success).toBe(false);
  });
});
