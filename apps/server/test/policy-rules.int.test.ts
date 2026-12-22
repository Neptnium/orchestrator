// What may run (`PUT /api/organizations/:id/policies/agents`, Settings ›
// Agents and models) and public links (`PUT …/policies/public-links`,
// Settings › Data): fields of the organization's policy, replaced in the
// stored policy without writing back any other field, and stored exactly as
// the Policies page's full replacement stores them.
import {
  type CreatedInvitation,
  type Me,
  type OrganizationPolicy,
  organizationAgentRulesPath,
  organizationPublicLinksPath,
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
let owner: Me;
let organizationId: string;
let policiesPath: string;
let agentsPath: string;
let linksPath: string;

beforeAll(async () => {
  test = await startSettingsServer();
  owner = await test.api.json<Me>('GET', '/api/auth/me');
  organizationId = owner.currentOrganization?.id ?? '';
  policiesPath = `/api/organizations/${organizationId}/policies`;
  agentsPath = organizationAgentRulesPath(organizationId);
  linksPath = organizationPublicLinksPath(organizationId);
});

afterAll(async () => {
  await stopSettingsServer(test);
});

const stored = async (): Promise<OrganizationPolicy> =>
  (await test.api.json<PolicySettings>('GET', policiesPath)).policy;

/** The stored policy as Postgres holds it, to compare bytes. */
async function storedText(): Promise<string> {
  const { rows } = await sql<{ text: string }>`
    select policy::text as text from organizations where id = ${organizationId}
  `.execute(test.db);
  return rows[0]?.text ?? '';
}

const replacePolicy = (policy: OrganizationPolicy) =>
  test.api.json<PolicySettings>('PUT', policiesPath, policy);

/**
 * Signs in a new member of the organization with a role.
 *
 * @param role - The role of the invitation.
 * @returns A client signed in as that member.
 */
async function joined(role: 'admin' | 'member'): Promise<ApiClient> {
  const invitation = await test.api.json<CreatedInvitation>(
    'POST',
    `/api/organizations/${organizationId}/invitations`,
    { email: `${role}-${Date.now().toString()}@example.test`, role },
  );
  const client = new ApiClient(test.server.url);
  const password = 'policy-rules-fixture-password';
  await client.json<Me>('POST', '/api/invitations/register', {
    token: invitation.token,
    password,
  });
  expect((await client.login(invitation.email, password)).status).toBe(200);
  return client;
}

const others: OrganizationPolicy = {
  requireRestrictedEgress: true,
  allowDockerfileBuilds: false,
  approvalsToMerge: 1,
};

beforeEach(async () => {
  await replacePolicy({});
});

describe('saving what may run', () => {
  it('replaces the three fields, removes those left out, and answers the policy', async () => {
    await replacePolicy({ ...others, maxApprovalMode: 'auto' });
    const answer = await test.api.json<PolicySettings>('PUT', agentsPath, {
      allowedAgents: ['fake', 'claude-code'],
      allowedModels: { 'claude-code': ['claude-opus-4-1'], codex: [] },
    });
    const expected = {
      ...others,
      allowedAgents: ['fake', 'claude-code'],
      allowedModels: { 'claude-code': ['claude-opus-4-1'], codex: [] },
    };
    expect(answer.policy).toEqual(expected);
    expect(await stored()).toEqual(expected);

    await test.api.json<PolicySettings>('PUT', agentsPath, {});
    expect(await stored()).toEqual(others);
  });

  it('stores the policy byte for byte as the Policies page does for the same fields', async () => {
    const rules = {
      allowedAgents: ['fake' as const],
      allowedModels: { 'claude-code': ['claude-opus-4-1'], codex: [] },
      maxApprovalMode: 'approve_for_me' as const,
    };
    await replacePolicy({ ...others, allowAnonymousArtifactLinks: false });
    await test.api.json<PolicySettings>('PUT', agentsPath, rules);
    const subject = await storedText();

    await replacePolicy({});
    // The Policies page sends the whole form, in its own field order.
    await replacePolicy({ ...rules, ...others, allowAnonymousArtifactLinks: false });
    expect(await storedText()).toBe(subject);
  });

  it('keeps what another administrator saved in the rest of the policy meanwhile', async () => {
    await replacePolicy({ allowedAgents: ['fake'] });
    // This page read the policy here. Then another page saves unrelated fields.
    const read = await stored();
    await replacePolicy({ ...read, ...others });
    await test.api.json<PolicySettings>('PUT', agentsPath, { maxApprovalMode: 'auto' });
    expect(await stored()).toEqual({ ...others, maxApprovalMode: 'auto' });
  });

  it('keeps every change when two saves run at the same time', async () => {
    for (let round = 0; round < 5; round++) {
      const registries = [`r${String(round)}.example.test`];
      const allowedAgents = round % 2 === 0 ? (['fake'] as const) : (['codex'] as const);
      await Promise.all([
        test.api.json<PolicySettings>('PUT', agentsPath, { allowedAgents }),
        test.server.app
          .get(OrganizationPoliciesService)
          .replace(owner, organizationId, (policy) => ({
            ...policy,
            allowedImageRegistries: registries,
          })),
      ]);
      expect(await stored()).toEqual({ allowedAgents, allowedImageRegistries: registries });
    }
  });

  it('refuses what the policy refuses, and another field', async () => {
    await replacePolicy({ allowedAgents: ['fake'] });
    for (const body of [
      { allowedAgents: ['not-an-agent'] },
      { maxApprovalMode: 'anything' },
      { allowedModels: { 'not-an-agent': ['m'] } },
      { allowedModels: { codex: [''] } },
      { approvalsToMerge: 1 },
      { allowAnonymousArtifactLinks: false },
    ]) {
      expect((await test.api.request('PUT', agentsPath, body)).status).toBe(400);
    }
    expect(await stored()).toEqual({ allowedAgents: ['fake'] });
  });
});

describe('saving the public links rule', () => {
  it('blocks and allows anonymous links, keeping every other field', async () => {
    await replacePolicy(others);
    const answer = await test.api.json<PolicySettings>('PUT', linksPath, {
      allowAnonymousArtifactLinks: false,
    });
    expect(answer.policy).toEqual({ ...others, allowAnonymousArtifactLinks: false });
    const subject = await storedText();
    await replacePolicy({});
    await replacePolicy({ ...others, allowAnonymousArtifactLinks: false });
    expect(await storedText()).toBe(subject);

    await test.api.json<PolicySettings>('PUT', linksPath, {});
    expect(await stored()).toEqual(others);
  });

  it('keeps every change when two saves run at the same time', async () => {
    for (let round = 0; round < 5; round++) {
      const registries = [`r${String(round)}.example.test`];
      const block = round % 2 === 0;
      await Promise.all([
        test.api.json<PolicySettings>(
          'PUT',
          linksPath,
          block ? { allowAnonymousArtifactLinks: false } : {},
        ),
        test.server.app
          .get(OrganizationPoliciesService)
          .replace(owner, organizationId, (policy) => ({
            ...policy,
            allowedImageRegistries: registries,
          })),
      ]);
      expect(await stored()).toEqual({
        allowedImageRegistries: registries,
        ...(block ? { allowAnonymousArtifactLinks: false } : {}),
      });
    }
  });
});

describe('who may save, and the audit', () => {
  it('lets an administrator save what may run, and only an owner change public links', async () => {
    const admin = await joined('admin');
    await replacePolicy({ allowAnonymousArtifactLinks: false });

    // An administrator saves what may run; the owner's rule stays.
    expect((await admin.request('PUT', agentsPath, { allowedAgents: ['fake'] })).status).toBe(200);
    expect(await stored()).toEqual({ allowedAgents: ['fake'], allowAnonymousArtifactLinks: false });

    // As on the Policies route, an administrator cannot change the rule:
    // setting another value is refused, leaving it out keeps the stored one.
    const refused = await admin.request('PUT', linksPath, { allowAnonymousArtifactLinks: true });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      code: 'anonymous_artifact_policy_owner_required',
    });
    const kept = await admin.json<PolicySettings>('PUT', linksPath, {});
    expect(kept.policy).toEqual({ allowedAgents: ['fake'], allowAnonymousArtifactLinks: false });
    expect(await stored()).toEqual({ allowedAgents: ['fake'], allowAnonymousArtifactLinks: false });
  });

  it('refuses a member and a visitor, and audits each save with its fields', async () => {
    const member = await joined('member');
    const anonymous = new ApiClient(test.server.url);
    for (const [path, body] of [
      [agentsPath, { allowedAgents: ['fake'] }],
      [linksPath, { allowAnonymousArtifactLinks: false }],
    ] as const) {
      expect((await member.request('PUT', path, body)).status).toBe(403);
      expect((await anonymous.request('PUT', path, body)).status).toBe(401);
    }
    expect(await stored()).toEqual({});

    const audits = async () =>
      test.db
        .selectFrom('audit_events')
        .select(['actor_user_id', 'outcome', 'metadata'])
        .where('action', '=', 'organization.policy_update')
        .where('target_id', '=', organizationId)
        .orderBy('id', 'desc')
        .execute();
    await test.api.json<PolicySettings>('PUT', agentsPath, { maxApprovalMode: 'auto' });
    expect((await audits())[0]).toMatchObject({
      actor_user_id: owner.id,
      outcome: 'success',
      metadata: { policyFields: ['allowedAgents', 'allowedModels', 'maxApprovalMode'] },
    });
    await test.api.json<PolicySettings>('PUT', linksPath, { allowAnonymousArtifactLinks: false });
    expect((await audits())[0]).toMatchObject({
      actor_user_id: owner.id,
      outcome: 'success',
      metadata: { policyFields: ['allowAnonymousArtifactLinks'] },
    });
  });
});
