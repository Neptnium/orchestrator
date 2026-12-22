// The merge rules of an organization (`PUT /api/organizations/:id/merge-rules`),
// which the Source control settings page saves: three fields of the
// organization's policy, replaced in the stored policy without writing back
// any other field.
import {
  type CreatedInvitation,
  type Me,
  type OrganizationPolicy,
  organizationMergeRulesPath,
  type PolicySettings,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OrganizationPoliciesService } from '../src/organizations/organization-policies.service.js';
import { ApiClient } from './harness.js';
import {
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

let test: SettingsTestServer;
let admin: Me;
let organizationId: string;
let policiesPath: string;
let rulesPath: string;

beforeAll(async () => {
  test = await startSettingsServer();
  admin = await test.api.json<Me>('GET', '/api/auth/me');
  organizationId = admin.currentOrganization?.id ?? '';
  policiesPath = `/api/organizations/${organizationId}/policies`;
  rulesPath = organizationMergeRulesPath(organizationId);
});

afterAll(async () => {
  await stopSettingsServer(test);
});

const stored = async (): Promise<OrganizationPolicy> =>
  (await test.api.json<PolicySettings>('GET', policiesPath)).policy;

const replacePolicy = (policy: OrganizationPolicy) =>
  test.api.json<PolicySettings>('PUT', policiesPath, policy);

async function team(name: string): Promise<string> {
  const created = await test.api.json<{ id: string }>(
    'POST',
    `/api/organizations/${organizationId}/teams`,
    { name },
    [200, 201],
  );
  return created.id;
}

beforeEach(async () => {
  await replacePolicy({});
});

describe('saving the merge rules', () => {
  it('replaces the three merge fields and answers the policy', async () => {
    const red = await team(`Red ${Date.now().toString()}`);
    await replacePolicy({ allowedAgents: ['fake'], approvalsToMerge: 1 });
    const answer = await test.api.json<PolicySettings>('PUT', rulesPath, {
      requirePullRequestReview: true,
      approvalsToMerge: 2,
      teamApprovalsToMerge: { [red]: 3 },
    });
    const expected = {
      allowedAgents: ['fake'],
      requirePullRequestReview: true,
      approvalsToMerge: 2,
      teamApprovalsToMerge: { [red]: 3 },
    };
    expect(answer.policy).toEqual(expected);
    expect(await stored()).toEqual(expected);

    // A field left out is removed: it adds no rule any more.
    await test.api.json<PolicySettings>('PUT', rulesPath, { approvalsToMerge: 1 });
    expect(await stored()).toEqual({ allowedAgents: ['fake'], approvalsToMerge: 1 });
  });

  it('keeps what another administrator saved in the rest of the policy meanwhile', async () => {
    await replacePolicy({ approvalsToMerge: 1, allowedAgents: ['fake'] });
    // This page read the policy here. Then another page saves unrelated fields.
    const read = await stored();
    await replacePolicy({
      ...read,
      maxApprovalMode: 'auto',
      requireRestrictedEgress: true,
      allowDockerfileBuilds: false,
    });
    // The save of the merge rules carries none of what was read before.
    await test.api.json<PolicySettings>('PUT', rulesPath, { approvalsToMerge: 3 });
    expect(await stored()).toEqual({
      allowedAgents: ['fake'],
      maxApprovalMode: 'auto',
      requireRestrictedEgress: true,
      allowDockerfileBuilds: false,
      approvalsToMerge: 3,
    });
  });

  it('keeps every change when the two saves run at the same time', async () => {
    await replacePolicy({ approvalsToMerge: 1 });
    for (let round = 0; round < 5; round++) {
      const approvals = (round % 3) + 2;
      const registries = [`r${String(round)}.example.test`];
      await Promise.all([
        test.api.json<PolicySettings>('PUT', rulesPath, { approvalsToMerge: approvals }),
        test.server.app
          .get(OrganizationPoliciesService)
          .replace(admin, organizationId, (policy) => ({
            ...policy,
            allowedImageRegistries: registries,
          })),
      ]);
      expect(await stored()).toEqual({
        approvalsToMerge: approvals,
        allowedImageRegistries: registries,
      });
    }
  });

  it('saves when a sandbox tier it does not touch is above a ceiling lowered since', async () => {
    // As after an operator lowered the installation ceiling: the tier saved
    // before stays in the policy, readable, and capped when a sandbox starts.
    const bounds = (await test.api.json<PolicySettings>('GET', policiesPath)).sandboxResourceBounds;
    if (bounds === undefined) throw new Error('no sandbox resource bounds');
    const above = { default: { cpus: bounds.ceiling.cpus + 1 } };
    await sql`
      update organizations
      set policy = ${JSON.stringify({ sandboxResources: above, approvalsToMerge: 1 })}::jsonb
      where id = ${organizationId}
    `.execute(test.db);
    expect(await stored()).toEqual({ sandboxResources: above, approvalsToMerge: 1 });

    const saved = await test.api.request('PUT', rulesPath, { approvalsToMerge: 2 });
    expect(saved.status).toBe(200);
    expect(await stored()).toEqual({ sandboxResources: above, approvalsToMerge: 2 });

    // Saving that tier again, as a change of the sandbox policy, is still refused.
    const refused = await test.api.request('PUT', policiesPath, {
      sandboxResources: above,
      approvalsToMerge: 2,
    });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: 'sandbox_resource_tier_above_bound' });
  });

  it('refuses what the policy refuses: a number out of bounds, another field, an unknown team', async () => {
    await replacePolicy({ approvalsToMerge: 1, allowedAgents: ['fake'] });
    for (const body of [
      { approvalsToMerge: 11 },
      { approvalsToMerge: -1 },
      { allowedAgents: ['claude-code'] },
      { teamApprovalsToMerge: { 'not-an-id': 1 } },
    ]) {
      expect((await test.api.request('PUT', rulesPath, body)).status).toBe(400);
    }
    const unknown = await test.api.request('PUT', rulesPath, {
      teamApprovalsToMerge: { '11111111-1111-4111-8111-111111111111': 1 },
    });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ code: 'unknown_team' });
    expect(await stored()).toEqual({ approvalsToMerge: 1, allowedAgents: ['fake'] });
  });

  it('is for those who manage the policy, and is audited with the fields it changes', async () => {
    const invitation = await test.api.json<CreatedInvitation>(
      'POST',
      `/api/organizations/${organizationId}/invitations`,
      { email: `member-${Date.now().toString()}@example.test`, role: 'member' },
    );
    const member = new ApiClient(test.server.url);
    const password = 'merge-rules-fixture-password';
    await member.json<Me>('POST', '/api/invitations/register', {
      token: invitation.token,
      password,
    });
    expect((await member.login(invitation.email, password)).status).toBe(200);
    expect((await member.request('PUT', rulesPath, { approvalsToMerge: 5 })).status).toBe(403);
    expect((await new ApiClient(test.server.url).request('PUT', rulesPath, {})).status).toBe(401);
    expect(await stored()).toEqual({});

    await test.api.json<PolicySettings>('PUT', rulesPath, { approvalsToMerge: 2 });
    const audits = await test.db
      .selectFrom('audit_events')
      .select(['actor_user_id', 'outcome', 'metadata'])
      .where('action', '=', 'organization.policy_update')
      .where('target_id', '=', organizationId)
      .orderBy('id', 'desc')
      .execute();
    expect(audits[0]).toMatchObject({
      actor_user_id: admin.id,
      outcome: 'success',
      metadata: {
        policyFields: ['requirePullRequestReview', 'approvalsToMerge', 'teamApprovalsToMerge'],
      },
    });
  });
});
