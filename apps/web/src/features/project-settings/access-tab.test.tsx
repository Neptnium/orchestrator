// @vitest-environment jsdom
import { organizationMembersPath, resourceTeamsPath, type ProjectAccess } from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { hasText, renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import {
  organizationAccount,
  sampleMembers,
  team,
} from '../../../test/fixtures/v2/organizations/data';
import {
  buttonNamed,
  settingsDialog,
  settingsTitle,
} from '../../../test/fixtures/v2/project-settings/dom';
import { teamDirectory } from '../../../test/fixtures/v2/organizations/teams';
import { json, noContent } from '../../../test/fixtures/v2/responses';
import { project } from '../../../test/fixtures/v2/shared/project';
import { settingsHref } from './settings-url';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('lets a downgraded project creator save visibility and selected members together', async () => {
  const me = organizationAccount('member');
  const members = sampleMembers(me);
  const added = members[1]!;
  const initial: ProjectAccess = {
    visibility: 'public',
    creatorId: me.id,
    canManage: true,
    members: [{ userId: me.id, addedBy: me.id, addedAt: team.createdAt }],
  };
  let state = initial;
  const projectPath = `/projects/${project.id}`;
  const accessPath = `/api${projectPath}/access`;
  const sampleProject = { ...project, organizationId: team.id, visibility: initial.visibility };
  const app = await renderApp({
    route: settingsHref(
      { pathname: `${projectPath}/board`, search: {}, hash: '' },
      { projectId: project.id, tab: 'access' },
    ),
    mock: { organizationAccount: me, sampleProject },
    respond: ({ method, pathname }) => {
      const current = { ...project, organizationId: team.id, visibility: state.visibility };
      if (pathname === '/api/projects') return json(200, [current]);
      if (pathname === `/api${projectPath}`) return json(200, current);
      if (pathname === organizationMembersPath(team.id)) return json(200, members);
      if (pathname !== accessPath) return undefined;
      if (method === 'PATCH') {
        state = {
          ...initial,
          visibility: 'private',
          members: [
            ...initial.members,
            { userId: added.userId, addedBy: me.id, addedAt: team.createdAt },
          ],
        };
      }
      return json(200, state);
    },
  });
  await waitFor(() => {
    expect(settingsTitle()).toBe('Access');
    return true;
  });
  const radio = await waitFor(() => {
    const option = settingsDialog()?.querySelector<HTMLInputElement>('input[value="private"]');
    if (option == null) throw new Error(settingsDialog()?.textContent ?? 'Project settings closed');
    return option;
  });
  click(radio);
  const search = await waitFor(() =>
    settingsDialog()?.querySelector<HTMLInputElement>('input[type="search"]'),
  );
  typeInto(search, added.email);
  const choices = settingsDialog()!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  expect(choices).toHaveLength(1);
  click(choices[0]!);
  click(buttonNamed('Save access'));
  await waitFor(() =>
    app.requests.some(({ method, path }) => method === 'PATCH' && path === accessPath),
  );
  expect(app.requests).toContainEqual({
    method: 'PATCH',
    path: accessPath,
    body: { visibility: 'private', memberIds: [me.id, added.userId] },
  });
  await waitFor(() => document.querySelector('header [aria-label="Private project"]'));
});

it('grants a team project access and shows its provenance', async () => {
  const designer = teamDirectory.teams[0]!;
  const path = resourceTeamsPath('project', project.id);
  let shared = false;
  const app = await renderApp({
    route: settingsHref(
      { pathname: `/projects/${project.id}/board`, search: {}, hash: '' },
      { projectId: project.id, tab: 'access' },
    ),
    mock: {
      organizationAccount: organizationAccount(),
      sampleProject: { ...project, organizationId: team.id, visibility: 'private' },
    },
    respond: ({ method, pathname }) => {
      if (pathname !== path) return undefined;
      if (method === 'PUT') {
        shared = true;
        return noContent();
      }
      const { id, name } = designer;
      const grants = shared ? [{ id, name, access: 'member' }] : [];
      return json(200, { canManage: true, grants, candidates: [{ id, name }], via: grants });
    },
  });
  await waitFor(() => hasText('Add team'));
  click(buttonNamed('Add team'));
  const option = await waitFor(() =>
    document.querySelector<HTMLButtonElement>('ul[aria-label="Available teams"] button'),
  );
  click(option);
  await waitFor(() => hasText('Access via Design'));
  expect(app.requests).toContainEqual({ method: 'PUT', path, body: { teamId: designer.id } });
});
