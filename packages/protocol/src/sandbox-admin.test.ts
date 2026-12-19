import { describe, expect, it } from 'vitest';
import { AdminSandboxListQuerySchema, AdminSandboxRowSchema } from './sandbox-admin.js';

const row = {
  sandboxId: '00000061-0000-4000-8000-000000000001',
  status: 'running',
  organization: { id: '00000061-0000-4000-8000-000000000002', name: 'Lab' },
  project: { id: '00000061-0000-4000-8000-000000000003', name: 'api' },
  session: null,
  sessionCount: 0,
  repository: null,
  location: { id: 'docker:this host', provider: 'docker', host: 'this host', label: 'Docker' },
  granted: null,
  usage: null,
  egress: { mode: 'open', allowlistSize: null },
  isolation: { unit: 'container', profile: 'standard' },
  dockerAccess: 'none',
  injectedSecrets: 0,
  startedAt: null,
};

describe('admin sandbox rows across versions', () => {
  it('accepts a row without unpushedChanges (an older server, or a list that did not ask)', () => {
    expect(AdminSandboxRowSchema.parse(row)).not.toHaveProperty('unpushedChanges');
  });

  it('accepts a row without its session list, and with one', () => {
    expect(AdminSandboxRowSchema.parse(row)).not.toHaveProperty('sessions');
    const sessions = [{ id: row.sandboxId, title: 'fix-login', owner: 'Priya' }];
    expect(AdminSandboxRowSchema.parse({ ...row, sessions }).sessions).toEqual(sessions);
  });

  it('accepts the flag when the list asked for it', () => {
    expect(AdminSandboxRowSchema.parse({ ...row, unpushedChanges: true }).unpushedChanges).toBe(
      true,
    );
  });

  it('splits changesFor into at most 100 sandbox ids', () => {
    const ids = [row.sandboxId, row.project.id];
    expect(AdminSandboxListQuerySchema.parse({ changesFor: ids.join(',') }).changesFor).toEqual(
      ids,
    );
    expect(
      AdminSandboxListQuerySchema.safeParse({
        changesFor: Array.from({ length: 101 }, () => row.sandboxId).join(','),
      }).success,
    ).toBe(false);
  });
});
