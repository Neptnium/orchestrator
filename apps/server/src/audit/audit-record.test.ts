import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  AUDIT_CSV_COLUMNS,
  type AuditEvent,
  MAX_AUDIT_METADATA_KEYS,
  MAX_AUDIT_METADATA_STRING_LENGTH,
  REDACTED,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { apiError } from '../common/api-error.js';
import { secrets } from '../common/secrets.js';
import { projectChanges } from '../projects/projects.controller.js';
import { auditFailureOf, sanitizeAuditMetadata } from './audit-record.js';
import { csvCell, csvLine } from './audit.controller.js';

const SECRET = 'zq-unit-7f3a9c0123456789abcdef';
secrets.add(SECRET);

describe('audit metadata', () => {
  it('replaces the value of a key that names a credential, whatever it is', () => {
    expect(
      sanitizeAuditMetadata({ name: 'GZCTF_TOKEN', password: 'hunter2', token: 42, value: null }),
    ).toEqual({ name: 'GZCTF_TOKEN', password: REDACTED, token: REDACTED, value: REDACTED });
  });

  it('redacts known secrets in keys, strings and lists', () => {
    expect(
      sanitizeAuditMetadata({
        reason: `failed with ${SECRET}`,
        names: ['A', SECRET],
        [SECRET]: 1,
      }),
    ).toEqual({
      reason: `failed with ${REDACTED}`,
      names: ['A', REDACTED],
      [REDACTED]: 1,
    });
  });

  it('keeps it flat and bounded', () => {
    const many = Object.fromEntries(
      Array.from({ length: MAX_AUDIT_METADATA_KEYS + 5 }, (_, index) => [`k${String(index)}`, 1]),
    );
    expect(Object.keys(sanitizeAuditMetadata(many))).toHaveLength(MAX_AUDIT_METADATA_KEYS);
    const result = sanitizeAuditMetadata({
      long: 'x'.repeat(MAX_AUDIT_METADATA_STRING_LENGTH + 10),
      nested: { a: [1, 2] },
      list: ['a', 1, { b: true }],
      infinite: Number.POSITIVE_INFINITY,
      skipped: undefined,
    });
    expect(result).toEqual({
      long: 'x'.repeat(MAX_AUDIT_METADATA_STRING_LENGTH),
      nested: '{"a":[1,2]}',
      list: ['a', '1', '{"b":true}'],
      infinite: null,
    });
  });
});

describe('outcome of a failed action', () => {
  it('denies refusals of who asked, fails the rest, and keeps the code but not the message', () => {
    expect(auditFailureOf(new ForbiddenException('no'))).toEqual({
      outcome: 'denied',
      metadata: { status: 403 },
    });
    expect(auditFailureOf(apiError(429, 'slow down', { code: 'throttled' }))).toEqual({
      outcome: 'denied',
      metadata: { status: 429, code: 'throttled' },
    });
    expect(auditFailureOf(new NotFoundException(SECRET))).toEqual({
      outcome: 'failure',
      metadata: { status: 404 },
    });
    expect(auditFailureOf(new Error(SECRET))).toEqual({
      outcome: 'failure',
      metadata: { status: 500 },
    });
  });
});

describe('CSV export', () => {
  it('neutralises cells a spreadsheet would run', () => {
    expect(csvCell('=SUM(A1)')).toBe(`"'=SUM(A1)"`);
    expect(csvCell('+1')).toBe(`"'+1"`);
    expect(csvCell('-1')).toBe(`"'-1"`);
    expect(csvCell('@cmd')).toBe(`"'@cmd"`);
    expect(csvCell('\tx')).toBe(`"'\tx"`);
  });

  it('quotes separators and quotes, and leaves plain text', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell(null)).toBe('');
  });

  it('writes the columns in order', () => {
    const event: AuditEvent = {
      id: '7',
      occurredAt: '2026-12-13T08:00:00.000Z',
      organizationId: null,
      actor: {
        kind: 'runner',
        sandboxId: '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f',
        sessionId: null,
      },
      action: 'runner.token_refused',
      target: { kind: 'sandbox', id: null },
      outcome: 'denied',
      ip: '10.0.0.2',
      userAgent: null,
      metadata: { code: 'unauthorized' },
    };
    expect(csvLine(event).trimEnd().split(',')).toHaveLength(AUDIT_CSV_COLUMNS.length);
    expect(csvLine(event)).toBe(
      '7,2026-12-13T08:00:00.000Z,,runner,0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f,,,runner.token_refused,sandbox,,denied,10.0.0.2,,"{""code"":""unauthorized""}"\r\n',
    );
  });
});

describe('project changes', () => {
  it('records each kind of change, settings by section only', () => {
    expect(
      projectChanges(
        {
          name: 'new',
          archived: true,
          settings: {
            scripts: { setup: [{ name: 'install', command: `echo ${SECRET}` }] },
            workerAutomation: { fixCiFailures: false },
          },
          branchPrefix: 'wk',
        } as Parameters<typeof projectChanges>[0],
        { name: 'old' } as Parameters<typeof projectChanges>[1],
      ),
    ).toEqual([
      { action: 'project.rename', metadata: { name: 'new', previousName: 'old' } },
      { action: 'project.archive', metadata: {} },
      {
        action: 'project.settings_update',
        metadata: { sections: ['scripts.setup', 'workerAutomation.fixCiFailures'] },
      },
      { action: 'project.update', metadata: { fields: ['branchPrefix'], branchPrefix: 'wk' } },
    ]);
  });
});
