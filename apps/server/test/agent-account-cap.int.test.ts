import { randomBytes, randomUUID } from 'node:crypto';
import { AgentAccountErrorSchema, type Me } from '@app/protocol';
import { expect, it } from 'vitest';
import type { ApiClient } from './harness.js';
import {
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

it('admits only one of two concurrent adds at each owner limit across server instances', async () => {
  const config = {
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
    ORCH_MONITOR_INTERVAL_MS: '3600000',
  };
  const first = await startSettingsServer(config);
  let second: SettingsTestServer | undefined;
  try {
    second = await startSettingsServer(config, { database: first.database });
    const owner = await first.api.json<Me>('GET', '/api/auth/me');
    const organizationId = owner.currentOrganization?.id;
    if (organizationId === undefined) throw new Error('Missing test organization');
    const admin = await second.other.json<Me>('GET', '/api/auth/me');
    await first.db
      .updateTable('organization_members')
      .set({ role: 'admin' })
      .where('organization_id', '=', organizationId)
      .where('user_id', '=', admin.id)
      .executeTakeFirstOrThrow();

    const checkLastSlot = async (
      api: ApiClient,
      path: string,
      limit: number,
      ownerColumn: 'user_id' | 'organization_id',
      ownerId: string,
    ): Promise<void> => {
      // Completed CLI sign-ins count toward the same limit as pasted keys.
      await first.db
        .insertInto('agent_accounts')
        .values(
          Array.from({ length: limit - 1 }, () => ({
            id: randomUUID(),
            [ownerColumn]: ownerId,
            agent: 'claude-code',
            kind: 'cli_login',
            label: 'Existing sign-in',
            signed_in: true,
          })),
        )
        .execute();
      const request = {
        agent: 'codex',
        secret: ['sk', `proj-Dummy${randomBytes(20).toString('hex')}`].join('-'),
      };
      const responses = await Promise.all([
        first.api.request('POST', path, request),
        api.request('POST', path, request),
      ]);
      expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
      for (const response of responses) {
        const body: unknown = await response.json();
        if (response.status === 409) {
          const error = AgentAccountErrorSchema.parse(body);
          expect(error.code).toBe('limit_reached');
          expect(error.message).toContain(String(limit));
        }
      }
      const rows = await first.db
        .selectFrom('agent_accounts')
        .select('id')
        .where(ownerColumn, '=', ownerId)
        .execute();
      expect(rows).toHaveLength(limit);
    };

    await checkLastSlot(second.api, '/api/agent-accounts', 50, 'user_id', owner.id);
    await checkLastSlot(
      second.other,
      `/api/organizations/${organizationId}/agent-accounts`,
      200,
      'organization_id',
      organizationId,
    );
    const login = await first.api.request('POST', '/api/agent-accounts/logins', { agent: 'codex' });
    expect(login.status).toBe(409);
    const error = AgentAccountErrorSchema.parse(await login.json());
    expect(error.code).toBe('limit_reached');
    expect(error.message).toContain('50 personal agent accounts');
  } finally {
    try {
      if (second !== undefined) await stopSettingsServer(second, true);
    } finally {
      await stopSettingsServer(first);
    }
  }
});
