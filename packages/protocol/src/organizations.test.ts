import { describe, expect, it } from 'vitest';
import {
  accessDenial,
  builtInAgentInstructions,
  APP_DISPLAY_NAME,
  APP_SLUG,
  assignableRoles,
  AUTHORIZATION_ACTIONS,
  AUTHORIZATION_MATRIX,
  type AuthorizationActor,
  type AuthorizationScope,
  CreatedInvitationSchema,
  CreateInvitationRequestSchema,
  CreateProjectRequestSchema,
  CreateRepositoryGrantRequestSchema,
  grantedSourceControlMatches,
  instanceRepositoryGrantPath,
  exactGrantPattern,
  isRepositoryGranted,
  migrationGrantPatterns,
  issuancesLosingCoverage,
  repositoryFromPath,
  organizationRepositoryGrantsPath,
  rankSourceControlConnections,
  repositoryGrantCovers,
  RepositoryGrantPatternSchema,
  type GrantableConnection,
  sourceControlConnectionIdentity,
  type SourceControlCandidate,
  DEFAULT_INVITATION_TTL_HOURS,
  DEFAULT_ORGANIZATION_NAME,
  DEFAULT_ORGANIZATION_SLUG,
  INVITATION_STATUSES,
  invitationTokenFromHash,
  InvitationTokenRequestSchema,
  invitationUrl,
  isAllowed,
  MAX_INVITATION_TTL_HOURS,
  MAX_AGENT_INSTRUCTIONS_BYTES,
  MAX_ORGANIZATION_SLUG_LENGTH,
  mayChangeRole,
  mayRevokeInvitation,
  MeSchema,
  ORGANIZATION_ERROR_CODES,
  ORGANIZATION_ERROR_HTTP_STATUS,
  ORGANIZATION_RESOLVERS,
  ORGANIZATION_ROLES,
  OrganizationApiErrorSchema,
  OrganizationAgentInstructionsSchema,
  organizationInvitationsPath,
  organizationMembersPath,
  organizationPath,
  type OrganizationResolver,
  type OrganizationRole,
  organizationSlug,
  PREVIEW_GRANT_PATH,
  OrganizationSlugSchema,
  OrganizationSummarySchema,
  ProjectSchema,
  RegisterWithInvitationRequestSchema,
  ROUTE_ACCESS,
  RunnerCommandSchema,
  roleAtLeast,
  SELF_RESOLVERS,
  SessionListQuerySchema,
  UpdateMemberRequestSchema,
  UpdateOrganizationRequestSchema,
  wouldLeaveNoOwner,
} from './index.js';

it('keeps the session attach instructions optional and applies the same byte limit as the API', () => {
  const attach = {
    kind: 'session.attach',
    commandId: '01900000-0000-7000-8000-000000002e71',
    sessionId: '01900000-0000-7000-8000-000000002e72',
    name: 'task',
    driver: 'fake',
    repoUrl: null,
    nextSeq: 2,
  };
  expect(RunnerCommandSchema.parse(attach)).toEqual(attach);
  const markdown = 'é'.repeat(MAX_AGENT_INSTRUCTIONS_BYTES / 2);
  expect(OrganizationAgentInstructionsSchema.parse({ markdown })).toEqual({ markdown });
  expect(RunnerCommandSchema.parse({ ...attach, agentInstructions: markdown })).toMatchObject({
    agentInstructions: markdown,
  });
  const oversized = markdown + 'a';
  expect(OrganizationAgentInstructionsSchema.safeParse({ markdown: oversized }).success).toBe(
    false,
  );
  expect(RunnerCommandSchema.safeParse({ ...attach, agentInstructions: oversized }).success).toBe(
    false,
  );
});

it('describes the role and lists worker management only for an orchestrator with the worker tool', () => {
  expect(builtInAgentInstructions('orchestrator')).toContain('orch-worker create');
  expect(builtInAgentInstructions('orchestrator', false)).not.toContain('orch-worker');
  expect(builtInAgentInstructions('worker')).not.toContain('orch-worker');
  expect(builtInAgentInstructions('reviewer')).toContain('You are a reviewer.');
});

it('explains how to link workspace files, pull requests and issues in each role', () => {
  const sections = (['orchestrator', 'worker', 'reviewer'] as const).map(
    (role) => /^## Links in replies\n\n[^\n]+\n\n[^\n]+/m.exec(builtInAgentInstructions(role))?.[0],
  );
  expect(new Set(sections).size).toBe(1);
  expect(sections[0]).toMatchInlineSnapshot(`
    "## Links in replies

    Link workspace files with their full path from the workspace root, for example \`[background.lua](lua/impl/background.lua)\` or \`lua/impl/background.lua:42\`. The link text may be just the file name.

    To show a pull request, merge request or issue, write its full URL, for example \`https://github.com/<owner>/<repo>/pull/<n>\` or \`https://gitlab.com/<group>/<project>/-/issues/<n>\`: the app turns it into a link that opens it inside the app. This only links to it; it creates nothing."
  `);
});

it('says how the provider CLIs reach the session repositories and open its pull request', () => {
  for (const role of ['orchestrator', 'worker', 'reviewer'] as const) {
    const text = builtInAgentInstructions(role);
    expect(text).toContain('`gh` and `glab` have temporary read access');
    expect(text).toContain('--repo <owner>/<repo>');
    expect(text).toContain('`gh pr create`');
  }
});

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const OTHER_ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e60';
const TS = '2026-12-13T10:00:00.000Z';
const TOKEN = 'A'.repeat(42) + '_';

/** Every actor that matters: each role, and no role, with and without the instance flag. */
const ACTORS: AuthorizationActor[] = [...ORGANIZATION_ROLES, null].flatMap((role) => [
  { role, instanceAdmin: false },
  { role, instanceAdmin: true },
]);

const actor = (role: OrganizationRole | null, instanceAdmin = false): AuthorizationActor => ({
  role,
  instanceAdmin,
});

describe('roles', () => {
  it('ranks owner > admin > member > viewer', () => {
    expect(roleAtLeast('owner', 'admin')).toBe(true);
    expect(roleAtLeast('admin', 'admin')).toBe(true);
    expect(roleAtLeast('member', 'admin')).toBe(false);
    expect(roleAtLeast('viewer', 'member')).toBe(false);
    for (const role of ORGANIZATION_ROLES) expect(roleAtLeast(role, 'viewer')).toBe(true);
    // The array lists them from the most to the least powerful.
    const ranks = ORGANIZATION_ROLES.map(
      (role) => ORGANIZATION_ROLES.filter((other) => roleAtLeast(role, other)).length,
    );
    expect(ranks).toEqual([4, 3, 2, 1]);
  });
});

describe('authorization matrix', () => {
  it('gives every action exactly one rule', () => {
    expect(Object.keys(AUTHORIZATION_MATRIX).sort()).toEqual([...AUTHORIZATION_ACTIONS].sort());
    expect(new Set(AUTHORIZATION_ACTIONS).size).toBe(AUTHORIZATION_ACTIONS.length);
    for (const action of AUTHORIZATION_ACTIONS) {
      expect(AUTHORIZATION_MATRIX[action].summary.length, action).toBeGreaterThan(0);
    }
  });

  it('gives every organization action a role, and instance actions to the instance admin only', () => {
    for (const action of AUTHORIZATION_ACTIONS) {
      const rule = AUTHORIZATION_MATRIX[action];
      if (rule.scope === 'instance') {
        expect(rule.minimumRole, action).toBeNull();
        expect(rule.instanceAdmin, action).toBe(true);
      } else {
        expect(rule.minimumRole, action).not.toBeNull();
      }
      // The instance admin governs organizations, not their work.
      if (rule.scope === 'project') expect(rule.instanceAdmin, action).toBe(false);
    }
  });

  it('limits viewer writes to artifact and workspace discussions, personally authorized handoff decisions and merge requests', () => {
    const viewerWrites = [
      'session.artifacts.comment',
      'session.review.comment',
      'session.handoff.decide',
      'session.merge.request',
    ];
    for (const action of AUTHORIZATION_ACTIONS) {
      const rule = AUTHORIZATION_MATRIX[action];
      if (rule.writes && !viewerWrites.includes(action)) {
        expect(rule.minimumRole, action).not.toBe('viewer');
        expect(isAllowed(actor('viewer'), action), action).toBe(false);
      }
    }
    const viewerMay = AUTHORIZATION_ACTIONS.filter((action) => isAllowed(actor('viewer'), action));
    expect(viewerMay.length).toBeGreaterThan(0);
    expect(viewerMay.filter((action) => AUTHORIZATION_MATRIX[action].writes)).toEqual(viewerWrites);
  });

  it('limits raw sandbox content and preview access to members', () => {
    expect(isAllowed(actor('viewer'), 'project.read')).toBe(true);
    expect(isAllowed(actor('viewer'), 'session.read')).toBe(true);
    expect(isAllowed(actor('viewer'), 'session.preview')).toBe(false);
    expect(isAllowed(actor('member'), 'session.preview')).toBe(true);
    expect(isAllowed(actor('viewer'), 'organization.read')).toBe(true);
    expect(isAllowed(actor('viewer'), 'session.workspace.read')).toBe(false);
    expect(isAllowed(actor('viewer'), 'session.browser.view')).toBe(false);
    expect(isAllowed(actor('viewer'), 'project.environment.read')).toBe(false);
    // Artifact metadata yes, its bytes (stored as uploaded) no.
    expect(isAllowed(actor('viewer'), 'session.artifacts.download')).toBe(false);
    expect(isAllowed(actor('member'), 'session.artifacts.download')).toBe(true);
    const actionOf = (method: string, path: string) =>
      ROUTE_ACCESS.find((route) => route.method === method && route.path === path)?.action;
    expect(actionOf('GET', '/api/artifacts/:id')).toBe('session.read');
    expect(actionOf('GET', '/api/artifacts/:id/content')).toBe('session.artifacts.download');
    expect(actionOf('GET', '/api/sessions/:id/workspace/threads')).toBe('session.workspace.read');
    expect(ROUTE_ACCESS.find((route) => route.path === '/api/artifacts')?.resolver).toBe(
      'artifact_filter',
    );
  });

  it('requires member artifact access to publish and uses bearer admission for public reads', () => {
    expect(isAllowed(actor('viewer'), 'session.artifacts.publish')).toBe(false);
    expect(isAllowed(actor('member'), 'session.artifacts.publish')).toBe(true);
    expect(ROUTE_ACCESS.find(({ path }) => path === '/api/published-artifact')).toMatchObject({
      action: null,
      resolver: 'artifact_publication_token',
    });
  });

  it('pins the minimum role of the actions the brief names', () => {
    const minimum = (action: (typeof AUTHORIZATION_ACTIONS)[number]) =>
      AUTHORIZATION_MATRIX[action].minimumRole;
    expect(minimum('project.read')).toBe('viewer');
    expect(minimum('session.create')).toBe('member');
    expect(minimum('session.prompt')).toBe('member');
    expect(minimum('session.approve_permission')).toBe('member');
    expect(minimum('project.settings.edit')).toBe('admin');
    expect(minimum('project.environment.manage')).toBe('admin');
    expect(minimum('members.manage')).toBe('admin');
    expect(minimum('invitations.manage')).toBe('admin');
    expect(minimum('audit_log.read')).toBe('admin');
    expect(minimum('project.delete')).toBe('owner');
    expect(minimum('organization.update')).toBe('owner');
    expect(minimum('source_control.manage')).toBeNull();
  });

  it('is monotone: a more powerful role may do everything a lower one may', () => {
    for (const action of AUTHORIZATION_ACTIONS) {
      for (const lower of ORGANIZATION_ROLES) {
        for (const higher of ORGANIZATION_ROLES) {
          if (roleAtLeast(higher, lower) && isAllowed(actor(lower), action)) {
            expect(isAllowed(actor(higher), action), `${higher} ${action}`).toBe(true);
          }
        }
      }
      // The instance flag never takes anything away.
      for (const role of [...ORGANIZATION_ROLES, null]) {
        if (isAllowed(actor(role), action)) expect(isAllowed(actor(role, true), action)).toBe(true);
      }
    }
  });

  it('allows exactly what accessDenial does not refuse, for every actor', () => {
    expect(ACTORS).toHaveLength(10);
    for (const who of ACTORS) {
      for (const action of AUTHORIZATION_ACTIONS) {
        const denial = accessDenial(who, action);
        expect(isAllowed(who, action)).toBe(denial === null);
        // A non-member never learns that the resource exists.
        if (
          denial !== null &&
          who.role === null &&
          AUTHORIZATION_MATRIX[action].scope !== 'instance'
        ) {
          expect(denial).toBe('not_found');
        }
      }
    }
  });

  it('answers not_found to non-members, role_required to members, instance_admin_required otherwise', () => {
    expect(accessDenial(actor(null), 'project.read')).toBe('not_found');
    expect(accessDenial(actor('viewer'), 'session.prompt')).toBe('role_required');
    expect(accessDenial(actor('owner'), 'source_control.manage')).toBe('instance_admin_required');
    expect(accessDenial(actor('member'), 'session.prompt')).toBeNull();
    for (const denial of ['not_found', 'role_required', 'instance_admin_required'] as const) {
      expect(ORGANIZATION_ERROR_CODES).toContain(denial);
    }
  });

  it('lets the instance admin govern any organization but not work in its projects', () => {
    const admin = actor(null, true);
    expect(isAllowed(admin, 'organization.read')).toBe(true);
    expect(isAllowed(admin, 'members.manage')).toBe(true);
    expect(isAllowed(admin, 'organization.update')).toBe(true);
    expect(isAllowed(admin, 'source_control.manage')).toBe(true);
    for (const action of AUTHORIZATION_ACTIONS) {
      if (AUTHORIZATION_MATRIX[action].scope === 'project') {
        expect(accessDenial(admin, action), action).toBe('not_found');
      }
    }
    expect(isAllowed(admin, 'project.create')).toBe(false);
    // As a member, the member's rules apply.
    expect(isAllowed(actor('member', true), 'session.prompt')).toBe(true);
  });
});

describe('role changes', () => {
  it('lets owners and the instance admin make any change, admins none involving owner', () => {
    for (const from of [...ORGANIZATION_ROLES, null]) {
      for (const to of [...ORGANIZATION_ROLES, null]) {
        expect(mayChangeRole(actor('owner'), from, to)).toBe(true);
        expect(mayChangeRole(actor(null, true), from, to)).toBe(true);
        expect(mayChangeRole(actor('admin'), from, to)).toBe(from !== 'owner' && to !== 'owner');
        expect(mayChangeRole(actor('member'), from, to)).toBe(false);
        expect(mayChangeRole(actor('viewer'), from, to)).toBe(false);
        expect(mayChangeRole(actor(null), from, to)).toBe(false);
      }
    }
  });

  it('lists the roles each actor may give', () => {
    expect(assignableRoles(actor('owner'))).toEqual(['owner', 'admin', 'member', 'viewer']);
    expect(assignableRoles(actor('admin'))).toEqual(['admin', 'member', 'viewer']);
    expect(assignableRoles(actor('member'))).toEqual([]);
    expect(assignableRoles(actor(null, true))).toEqual([...ORGANIZATION_ROLES]);
  });

  it('lets only those who may take the owner role away revoke or replace an owner invitation', () => {
    expect(mayRevokeInvitation(actor('admin'), 'owner')).toBe(false);
    expect(mayRevokeInvitation(actor('admin'), 'admin')).toBe(true);
    expect(mayRevokeInvitation(actor('owner'), 'owner')).toBe(true);
    expect(mayRevokeInvitation(actor(null, true), 'owner')).toBe(true);
    expect(mayRevokeInvitation(actor('member'), 'viewer')).toBe(false);
    // The replacement case: an admin may invite a member, but not replace a pending owner invitation.
    expect(mayChangeRole(actor('admin'), null, 'member')).toBe(true);
    expect(mayRevokeInvitation(actor('admin'), 'owner')).toBe(false);
  });

  it('refuses to leave an organization without an owner', () => {
    expect(wouldLeaveNoOwner(1, 'owner', 'admin')).toBe(true);
    expect(wouldLeaveNoOwner(1, 'owner', null)).toBe(true);
    expect(wouldLeaveNoOwner(1, 'owner', 'owner')).toBe(false);
    expect(wouldLeaveNoOwner(2, 'owner', null)).toBe(false);
    expect(wouldLeaveNoOwner(1, 'admin', null)).toBe(false);
  });
});

describe('route access', () => {
  const scopeOf: Record<OrganizationResolver, AuthorizationScope | null> = {
    project: 'project',
    project_scope: 'project',
    project_filter: 'project',
    artifact_filter: 'project',
    session: 'project',
    sandbox: 'project',
    cue: 'project',
    automation: 'project',
    review: 'project',
    artifact: 'project',
    body_project: 'project',
    organization_filter: 'project',
    audit_filter: 'organization',
    organization: 'organization',
    organization_body: 'organization',
    instance: 'instance',
    personal: null,
    invitation_token: null,
    external_identity: null,
    runner_token: null,
    artifact_publication_token: null,
  };

  it('lists each route once', () => {
    const keys = ROUTE_ACCESS.map((route) => `${route.method} ${route.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const route of ROUTE_ACCESS) {
      if (route.origin === undefined) expect(route.path.startsWith('/api/'), route.path).toBe(true);
      expect(route.path, route.path).not.toMatch(/[?#]/);
    }
    const previewPaths = ROUTE_ACCESS.filter((route) => route.origin === 'preview').map(
      (route) => `${route.method} ${route.path}`,
    );
    expect(previewPaths).toEqual([`GET ${PREVIEW_GRANT_PATH}`, 'ALL /*previewPath']);
  });

  it('checks an action on every route but those of the caller’s own data', () => {
    expect(Object.keys(scopeOf).sort()).toEqual([...ORGANIZATION_RESOLVERS].sort());
    for (const route of ROUTE_ACCESS) {
      const key = `${route.method} ${route.path}`;
      if (route.action === null) {
        expect(SELF_RESOLVERS, key).toContain(route.resolver);
      } else {
        expect(SELF_RESOLVERS, key).not.toContain(route.resolver);
        expect(AUTHORIZATION_MATRIX[route.action].scope, key).toBe(scopeOf[route.resolver]);
      }
    }
  });

  it('maps every mutating route to a write action and every read to a read action', () => {
    for (const route of ROUTE_ACCESS) {
      if (route.action === null) continue;
      expect(AUTHORIZATION_MATRIX[route.action].writes, `${route.method} ${route.path}`).toBe(
        route.method !== 'GET' || route.callback,
      );
    }
  });

  it('marks connection callbacks and preview grant redemption as GETs that write', () => {
    const callbacks = ROUTE_ACCESS.filter((route) => route.callback).map((route) => route.path);
    expect(callbacks).toEqual([
      PREVIEW_GRANT_PATH,
      '/api/source-control/github/manifest/form',
      '/api/source-control/github/callback',
      '/api/source-control/github/:id/setup',
      '/api/source-control/gitlab/callback',
    ]);
    for (const route of ROUTE_ACCESS.filter((route) => route.callback)) {
      expect(route.method).toBe('GET');
    }
  });

  it('allows viewers to comment and reach handoff actions with resource-level checks', () => {
    const viewerMutations: string[] = [];
    for (const route of ROUTE_ACCESS) {
      if ((route.method === 'GET' && !route.callback) || route.action === null) continue;
      if (isAllowed(actor('viewer'), route.action))
        viewerMutations.push(`${route.method} ${route.path}`);
    }
    expect(viewerMutations).toEqual([
      'POST /api/sessions/:id/handoff/transfer',
      'POST /api/sessions/:id/handoff/accept',
      'POST /api/sessions/:id/handoff/decline',
      'POST /api/sessions/:id/handoff/cancel',
      'POST /api/sessions/:id/merge-requests',
      'POST /api/sessions/:id/workspace/threads',
      'PATCH /api/sessions/:id/workspace/threads/:threadId',
      'POST /api/artifacts/:id/comments',
      'PATCH /api/artifacts/:id/comments/:threadId',
    ]);
  });

  it('covers the actions the routes need, and keeps project-scoped paths unchanged', () => {
    const used = new Set(ROUTE_ACCESS.flatMap((route) => (route.action ? [route.action] : [])));
    // Project deletion is reserved for its future route.
    const unused = AUTHORIZATION_ACTIONS.filter((action) => !used.has(action));
    expect(unused).toEqual(['project.delete']);
    for (const route of ROUTE_ACCESS) {
      if (route.status === 'new') continue;
      expect(route.path, route.path).not.toMatch(/organization/);
    }
  });
});

describe('organization schemas', () => {
  it('names the default organization from naming.ts', () => {
    expect(DEFAULT_ORGANIZATION_NAME).toBe(APP_DISPLAY_NAME);
    expect(DEFAULT_ORGANIZATION_SLUG).toBe(APP_SLUG);
    expect(OrganizationSlugSchema.safeParse(DEFAULT_ORGANIZATION_SLUG).success).toBe(true);
  });

  it.each([
    ['Acme Inc.', 'acme-inc'],
    ['Équipe Noël', 'equipe-noel'],
    ['  --x__y--  ', 'x-y'],
    ['日本語', 'organization'],
    ['', 'organization'],
  ])('slugs %j as %j', (name, slug) => {
    expect(organizationSlug(name)).toBe(slug);
    expect(OrganizationSlugSchema.safeParse(organizationSlug(name)).success).toBe(true);
  });

  it('keeps derived slugs short and valid', () => {
    const slug = organizationSlug(`${'a'.repeat(MAX_ORGANIZATION_SLUG_LENGTH - 1)} b`);
    expect(slug.length).toBeLessThanOrEqual(MAX_ORGANIZATION_SLUG_LENGTH);
    expect(OrganizationSlugSchema.safeParse(slug).success).toBe(true);
  });

  it.each([
    ['acme', true],
    ['a', true],
    ['team-a', true],
    ['', false],
    ['-a', false],
    ['a-', false],
    ['Acme', false],
    ['a/b', false],
    ['x'.repeat(MAX_ORGANIZATION_SLUG_LENGTH + 1), false],
  ])('slug %j valid: %s', (value, valid) => {
    expect(OrganizationSlugSchema.safeParse(value).success).toBe(valid);
  });

  it('validates a display name edit and rejects slug changes', () => {
    expect(UpdateOrganizationRequestSchema.parse({ name: ' Acme ' })).toEqual({ name: 'Acme' });
    expect(UpdateOrganizationRequestSchema.safeParse({ name: '' }).success).toBe(false);
    expect(UpdateOrganizationRequestSchema.safeParse({}).success).toBe(false);
    expect(
      UpdateOrganizationRequestSchema.safeParse({ name: 'Acme', slug: 'acme-2' }).success,
    ).toBe(false);
  });

  it('parses an organization summary, with a null role for an instance admin', () => {
    const summary = { id: ID, name: 'Acme', slug: 'acme', createdAt: TS, memberCount: 3 };
    expect(OrganizationSummarySchema.parse({ ...summary, role: 'owner' }).role).toBe('owner');
    expect(OrganizationSummarySchema.parse({ ...summary, role: null }).role).toBeNull();
    expect(OrganizationSummarySchema.safeParse({ ...summary, role: 'boss' }).success).toBe(false);
  });

  it('adds the current organization to Me, optional for older servers', () => {
    expect(MeSchema.parse({ id: ID, email: 'a@b.c' }).currentOrganization).toBeUndefined();
    expect(
      MeSchema.parse({ id: ID, email: 'a@b.c', admin: true, currentOrganization: null })
        .currentOrganization,
    ).toBeNull();
    const current = { id: OTHER_ID, name: 'Acme', slug: 'acme', role: 'member' };
    expect(
      MeSchema.parse({ id: ID, email: 'a@b.c', currentOrganization: current }).currentOrganization,
    ).toEqual(current);
  });

  it('adds the organization to projects and list queries, optional for older servers', () => {
    const project = ProjectSchema.parse({
      id: ID,
      name: 'p',
      repoUrl: 'https://github.com/octocat/Hello-World.git',
      defaultBranch: 'main',
      branchPrefix: 'orch',
      color: '#7b61ff',
      initial: 'p',
      createdAt: TS,
      updatedAt: TS,
    });
    expect(project.organizationId).toBeUndefined();
    expect(ProjectSchema.parse({ ...project, organizationId: OTHER_ID }).organizationId).toBe(
      OTHER_ID,
    );
    expect(
      CreateProjectRequestSchema.parse({
        name: 'p',
        repoUrl: 'https://github.com/octocat/Hello-World.git',
        organizationId: OTHER_ID,
      }).organizationId,
    ).toBe(OTHER_ID);
    expect(SessionListQuerySchema.parse({ organizationId: OTHER_ID }).organizationId).toBe(
      OTHER_ID,
    );
    expect(SessionListQuerySchema.safeParse({ organizationId: 'x' }).success).toBe(false);
  });

  it('builds the paths of the new routes', () => {
    expect(organizationPath(ID)).toBe(`/api/organizations/${ID}`);
    expect(organizationMembersPath(ID)).toBe(`/api/organizations/${ID}/members`);
    expect(organizationMembersPath(ID, OTHER_ID)).toBe(
      `/api/organizations/${ID}/members/${OTHER_ID}`,
    );
    expect(organizationInvitationsPath(ID, OTHER_ID)).toBe(
      `/api/organizations/${ID}/invitations/${OTHER_ID}`,
    );
    expect(() => organizationPath('../x')).toThrow();
  });
});

describe('members and invitations', () => {
  it('validates a role change', () => {
    expect(UpdateMemberRequestSchema.parse({ role: 'viewer' })).toEqual({ role: 'viewer' });
    expect(UpdateMemberRequestSchema.safeParse({ role: 'guest' }).success).toBe(false);
    expect(UpdateMemberRequestSchema.safeParse({}).success).toBe(false);
  });

  it('normalizes the email and defaults the expiry of an invitation', () => {
    expect(
      CreateInvitationRequestSchema.parse({ email: ' Ada@Example.COM ', role: 'member' }),
    ).toEqual({
      email: 'ada@example.com',
      role: 'member',
      expiresInHours: DEFAULT_INVITATION_TTL_HOURS,
    });
    const valid = { email: 'a@b.co', role: 'viewer' };
    expect(CreateInvitationRequestSchema.safeParse({ ...valid, email: 'nope' }).success).toBe(
      false,
    );
    expect(CreateInvitationRequestSchema.safeParse({ ...valid, role: undefined }).success).toBe(
      false,
    );
    expect(CreateInvitationRequestSchema.safeParse({ ...valid, expiresInHours: 0 }).success).toBe(
      false,
    );
    expect(
      CreateInvitationRequestSchema.safeParse({
        ...valid,
        expiresInHours: MAX_INVITATION_TTL_HOURS + 1,
      }).success,
    ).toBe(false);
    expect(CreateInvitationRequestSchema.safeParse({ ...valid, expiresInHours: 1.5 }).success).toBe(
      false,
    );
  });

  it('carries the token once, in a link that keeps it out of server logs', () => {
    const url = invitationUrl('https://orch.example.com/', TOKEN);
    expect(url).toBe(`https://orch.example.com/invite#${TOKEN}`);
    expect(invitationTokenFromHash(new URL(url).hash)).toBe(TOKEN);
    expect(invitationTokenFromHash(TOKEN)).toBe(TOKEN);
    expect(invitationTokenFromHash('#short')).toBeNull();
    expect(() => invitationUrl('https://orch.example.com', 'short')).toThrow();
    const created = CreatedInvitationSchema.parse({
      id: ID,
      organizationId: OTHER_ID,
      email: 'ada@example.com',
      role: 'member',
      status: 'pending',
      invitedBy: 'owner@example.com',
      createdAt: TS,
      expiresAt: TS,
      acceptedAt: null,
      revokedAt: null,
      token: TOKEN,
      url,
    });
    expect(created.token).toBe(TOKEN);
    expect(
      CreatedInvitationSchema.safeParse({ ...created, url: 'javascript:alert(1)' }).success,
    ).toBe(false);
    expect(INVITATION_STATUSES).toEqual(['pending', 'accepted', 'revoked', 'expired']);
  });

  it('validates the accept and register bodies', () => {
    expect(InvitationTokenRequestSchema.safeParse({ token: TOKEN }).success).toBe(true);
    expect(InvitationTokenRequestSchema.safeParse({ token: `${TOKEN}x` }).success).toBe(false);
    expect(
      RegisterWithInvitationRequestSchema.safeParse({ token: TOKEN, password: 'short' }).success,
    ).toBe(false);
    expect(
      RegisterWithInvitationRequestSchema.safeParse({ token: TOKEN, password: 'long enough' })
        .success,
    ).toBe(true);
  });

  it('gives every error code an HTTP status and parses the error body', () => {
    expect(Object.keys(ORGANIZATION_ERROR_HTTP_STATUS).sort()).toEqual(
      [...ORGANIZATION_ERROR_CODES].sort(),
    );
    for (const code of ['invitation_expired', 'invitation_revoked', 'invitation_used'] as const) {
      expect(ORGANIZATION_ERROR_HTTP_STATUS[code]).toBe(410);
    }
    expect(ORGANIZATION_ERROR_HTTP_STATUS.not_found).toBe(404);
    const body = OrganizationApiErrorSchema.parse({
      statusCode: 403,
      error: 'Forbidden',
      message: 'This needs the admin role',
      code: 'role_required',
      requiredRole: 'admin',
    });
    expect(body.requiredRole).toBe('admin');
    expect(
      OrganizationApiErrorSchema.parse({
        statusCode: 409,
        error: 'Conflict',
        message: 'last owner',
        code: 'last_owner',
      }).requiredRole,
    ).toBeUndefined();
  });
});

describe('repository grants', () => {
  const GITHUB = 'https://github.com';
  const identityOf = (id: string) =>
    sourceControlConnectionIdentity({
      provider: 'github',
      repositoryHost: 'github.com',
      appId: id === ID ? '101' : '202',
    });
  const grant = (connectionId: string, pattern: string) => ({
    connectionId,
    connectionIdentity: identityOf(connectionId),
    pattern,
  });
  const candidate = (
    id: string,
    createdAt: string,
  ): SourceControlCandidate & GrantableConnection => ({
    identity: identityOf(id),
    id,
    provider: 'github',
    source: 'settings',
    repositoryHost: 'github.com',
    createdAt,
    reach: null,
  });
  const connections = [candidate(ID, TS), candidate(OTHER_ID, '2026-12-13T11:00:00.000Z')];
  const ranked = rankSourceControlConnections(`${GITHUB}/Acme/API.git`, connections);

  it.each([
    ['*', true],
    ['acme/*', true],
    ['acme/api', true],
    [' Acme/API ', true],
    ['acme/tools/cli', true],
    ['acme/tools/*', true],
    ['', false],
    ['acme', false],
    ['*/api', false],
    ['acme/*/x', false],
    ['/acme/api', false],
    ['acme//api', false],
    ['acme/..', false],
    ['-acme/api', false],
    ['acme/api?x', false],
  ])('pattern %j valid: %s', (pattern, valid) => {
    expect(RepositoryGrantPatternSchema.safeParse(pattern).success).toBe(valid);
  });

  it('lower-cases patterns', () => {
    expect(RepositoryGrantPatternSchema.parse(' Acme/API ')).toBe('acme/api');
    expect(
      CreateRepositoryGrantRequestSchema.parse({
        organizationId: ID,
        connectionId: OTHER_ID,
        pattern: 'Acme/*',
      }).pattern,
    ).toBe('acme/*');
  });

  it('covers a repository by pattern, ignoring case', () => {
    const api = { owner: 'Acme', name: 'API' };
    expect(repositoryGrantCovers('*', api)).toBe(true);
    expect(repositoryGrantCovers('acme/*', api)).toBe(true);
    expect(repositoryGrantCovers('acme/api', api)).toBe(true);
    expect(repositoryGrantCovers('acme/web', api)).toBe(false);
    expect(repositoryGrantCovers('acme-labs/*', api)).toBe(false);
    expect(repositoryGrantCovers('acm/*', api)).toBe(false);
    // GitLab subgroups: a group's wildcard covers them, a subgroup's does not cover its parent.
    const cli = { owner: 'acme/tools', name: 'cli' };
    expect(repositoryGrantCovers('acme/*', cli)).toBe(true);
    expect(repositoryGrantCovers('acme/tools/*', cli)).toBe(true);
    expect(repositoryGrantCovers('acme/tools/cli', cli)).toBe(true);
    expect(repositoryGrantCovers('acme/tools/*', api)).toBe(false);
  });

  it('keeps only the connections a grant of the organization covers', () => {
    expect(ranked.map((match) => match.connection.id)).toEqual([ID, OTHER_ID]);
    // No grant (a session without a project, or an organization without one): no connection.
    expect(grantedSourceControlMatches(ranked, [])).toEqual([]);
    // A grant on the second connection only: the first one never serves the repository.
    expect(
      grantedSourceControlMatches(ranked, [grant(OTHER_ID, 'acme/*')]).map(
        (match) => match.connection.id,
      ),
    ).toEqual([OTHER_ID]);
    // A grant for another repository, or the right repository on another connection: nothing.
    expect(grantedSourceControlMatches(ranked, [grant(ID, 'acme/web')])).toEqual([]);
    expect(
      grantedSourceControlMatches(ranked, [grant('0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e61', '*')]),
    ).toEqual([]);
    // Order is kept.
    expect(
      grantedSourceControlMatches(ranked, [grant(OTHER_ID, '*'), grant(ID, 'acme/api')]).map(
        (match) => match.connection.id,
      ),
    ).toEqual([ID, OTHER_ID]);
  });

  it('authorizes the repository the provider resolved, not only the path the URL names', () => {
    const grants = [grant(ID, 'acme/*')];
    // The URL names acme/api: the connection is picked.
    expect(grantedSourceControlMatches(ranked, grants).map((match) => match.connection.id)).toEqual(
      [ID],
    );
    // The provider follows a move to other/api: no credential, no action.
    const moved = repositoryFromPath('other/api');
    expect(moved).toEqual({ owner: 'other', name: 'api' });
    expect(isRepositoryGranted(grants, connections[0]!, moved!)).toBe(false);
    expect(
      isRepositoryGranted(grants, connections[0]!, repositoryFromPath('Acme/tools/cli')!),
    ).toBe(true);
    expect(isRepositoryGranted(grants, connections[1]!, repositoryFromPath('acme/api')!)).toBe(
      false,
    );
    expect(isRepositoryGranted([], connections[0]!, repositoryFromPath('acme/api')!)).toBe(false);
  });

  it('revokes a token once the last grant covering it is gone, overlapping grants included', () => {
    const exact = grant(ID, 'acme/api');
    const wildcard = grant(ID, 'acme/*');
    const tokens = [
      { id: 'settled-under-exact', repository: { owner: 'acme', name: 'api' } },
      { id: 'settled-under-wildcard', repository: { owner: 'acme', name: 'web' } },
    ];
    // Deleting the exact grant: the wildcard still covers both tokens.
    expect(issuancesLosingCoverage(tokens, [wildcard], connections[0]!)).toEqual([]);
    // Deleting the wildcard afterwards: both lose coverage, whichever grant they were settled with.
    expect(issuancesLosingCoverage(tokens, [], connections[0]!).map((token) => token.id)).toEqual([
      'settled-under-exact',
      'settled-under-wildcard',
    ]);
    // Deleting the wildcard first: only the token the exact grant does not cover.
    expect(
      issuancesLosingCoverage(tokens, [exact], connections[0]!).map((token) => token.id),
    ).toEqual(['settled-under-wildcard']);
  });

  it('binds GitLab grants to the verified account, and matches nothing while unverified', () => {
    const gitlab = (accountId?: string) =>
      sourceControlConnectionIdentity({
        provider: 'gitlab',
        repositoryHost: 'gitlab.example.com',
        appId: 'app-1',
        ...(accountId === undefined ? {} : { accountId }),
      });
    expect(gitlab('42')).toBe('gitlab:gitlab.example.com:app-1:42');
    const grants = [{ connectionId: ID, connectionIdentity: gitlab('42'), pattern: 'acme/*' }];
    const api = { owner: 'acme', name: 'api' };
    expect(isRepositoryGranted(grants, { id: ID, identity: gitlab('42') }, api)).toBe(true);
    // Reauthorized by another GitLab user: same row, host and application, other account.
    expect(isRepositoryGranted(grants, { id: ID, identity: gitlab('77') }, api)).toBe(false);
    // Reauthorized and not yet verified: ineligible.
    expect(isRepositoryGranted(grants, { id: ID, identity: null }, api)).toBe(false);
  });

  it('seeds the stored and the canonical path of a moved repository', () => {
    const stored = { owner: 'Acme', name: 'API' };
    expect(exactGrantPattern(stored)).toBe('acme/api');
    expect(RepositoryGrantPatternSchema.safeParse(exactGrantPattern(stored)).success).toBe(true);
    expect(migrationGrantPatterns(stored, { owner: 'other/team', name: 'api' })).toEqual([
      'acme/api',
      'other/team/api',
    ]);
    expect(migrationGrantPatterns(stored, { owner: 'acme', name: 'api' })).toEqual(['acme/api']);
    expect(migrationGrantPatterns(stored, null)).toEqual(['acme/api']);
    // Both seeded grants let the working project through the canonical check.
    const grants = migrationGrantPatterns(stored, { owner: 'other/team', name: 'api' }).map(
      (pattern) => grant(ID, pattern),
    );
    expect(isRepositoryGranted(grants, connections[0]!, { owner: 'other/team', name: 'api' })).toBe(
      true,
    );
  });

  it('stops a grant when its connection changes identity', () => {
    const grants = [grant(ID, '*')];
    const api = { owner: 'acme', name: 'api' };
    expect(isRepositoryGranted(grants, connections[0]!, api)).toBe(true);
    // The environment's App keeps its id but now names another App, or another host.
    for (const identity of [
      sourceControlConnectionIdentity({
        provider: 'github',
        repositoryHost: 'github.com',
        appId: '999',
      }),
      sourceControlConnectionIdentity({
        provider: 'github',
        repositoryHost: 'ghe.example.com',
        appId: '101',
      }),
    ]) {
      expect(isRepositoryGranted(grants, { id: ID, identity }, api)).toBe(false);
      expect(
        grantedSourceControlMatches(
          ranked.map((match) => ({ ...match, connection: { ...match.connection, identity } })),
          grants,
        ),
      ).toEqual([]);
    }
    expect(
      sourceControlConnectionIdentity({
        provider: 'github',
        repositoryHost: 'GitHub.com',
        appId: '1',
      }),
    ).toBe('github:github.com:1');
  });

  it.each([
    ['acme/api', { owner: 'acme', name: 'api' }],
    ['acme/tools/cli', { owner: 'acme/tools', name: 'cli' }],
    ['acme', null],
    ['acme/', null],
    ['/api', null],
    ['acme//api', null],
    ['', null],
  ])('reads the provider path %j', (path, repository) => {
    expect(repositoryFromPath(path)).toEqual(repository);
  });

  it('lets only the instance admin grant repositories, and organization admins read them', () => {
    for (const role of ORGANIZATION_ROLES) {
      expect(accessDenial(actor(role), 'repository_grants.manage')).toBe('instance_admin_required');
    }
    expect(isAllowed(actor(null, true), 'repository_grants.manage')).toBe(true);
    expect(isAllowed(actor('admin'), 'repository_grants.read')).toBe(true);
    expect(isAllowed(actor('member'), 'repository_grants.read')).toBe(false);
    expect(isAllowed(actor(null, true), 'repository_grants.read')).toBe(true);
    expect(organizationRepositoryGrantsPath(ID)).toBe(`/api/organizations/${ID}/repository-grants`);
    expect(instanceRepositoryGrantPath(ID)).toBe(`/api/instance/repository-grants/${ID}`);
  });
});
