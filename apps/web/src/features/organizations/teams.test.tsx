// @vitest-environment jsdom
import { organizationTeamsPath, resourceTeamsPath, type TeamList } from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { field, hasText, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { sampleTeamImpact, teamDirectory } from '../../../test/fixtures/v2/organizations/teams';
import { json, noContent } from '../../../test/fixtures/v2/responses';
import { sharedSessionPath } from '../../../test/fixtures/v2/session/people';

const route = '/settings/organization/teams';
const path = organizationTeamsPath(team.id);

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

it('creates and renames a team and adds an organization member from the picker', async () => {
  const identity = { id: teamDirectory.teams[0]!.id, name: 'Research' };
  const draft: TeamList = { canManage: true, teams: [] };
  const app = await renderApp({
    route,
    mock: { organizationAccount: organizationAccount('admin') },
    respond: ({ method, pathname, body }) => {
      if (pathname === path && method === 'POST') {
        draft.teams.push({ ...identity, members: [], grants: [] });
        return json(201, identity);
      }
      if (pathname === path) return json(200, draft);
      if (method === 'PATCH' && pathname === `${path}/${identity.id}`) {
        const name = (body as { name: string }).name;
        draft.teams[0]!.name = name;
        return json(200, { ...identity, name });
      }
      if (method === 'PUT' && pathname.startsWith(`${path}/${identity.id}/members/`)) {
        draft.teams[0]!.members.push(teamDirectory.teams[0]!.members[0]!);
        return noContent();
      }
      return undefined;
    },
  });
  await waitFor(() => hasText('No teams to show.'));
  click(button('New team'));
  typeInto(field('Team name')!, identity.name);
  click(button('Create team'));
  await waitFor(() => hasText('No members.'));
  click(button('Rename'));
  typeInto(field('Team name')!, 'Research operations');
  click(button('Save name'));
  await waitFor(() => hasText('Research operations'));
  click(button('Add member'));
  const search = await waitFor(() =>
    document.querySelector<HTMLInputElement>('input[aria-label="Find a person"]'),
  );
  typeInto(search, 'alex');
  await waitFor(() => hasText('alex@example.com'));
  click(button('alex@example.com'));
  await waitFor(() => hasText('Alex Morgan'));
  expect(app.requests).toContainEqual({ method: 'POST', path, body: { name: 'Research' } });
  expect(
    app.requests.some(
      ({ method, path: requested }) =>
        method === 'PUT' && requested.includes(`${identity.id}/members/`),
    ),
  ).toBe(true);
});

it('shows who loses access before allowing member removal', async () => {
  const design = teamDirectory.teams[0]!;
  let previewAvailable = false;
  let removed = false;
  const app = await renderApp({
    route,
    mock: { organizationAccount: organizationAccount() },
    respond: ({ method, pathname }) => {
      if (pathname === path)
        return json(200, {
          ...teamDirectory,
          teams: [{ ...design, members: removed ? design.members.slice(1) : design.members }],
        });
      if (pathname.endsWith('/impact')) {
        return previewAvailable
          ? json(200, sampleTeamImpact)
          : json(503, { message: 'Preview unavailable' });
      }
      if (method === 'DELETE') {
        removed = true;
        return noContent();
      }
      return undefined;
    },
  });
  click(
    await waitFor(() => document.querySelector<HTMLButtonElement>('ul[aria-label="Teams"] button')),
  );
  click(button('Remove Alex Morgan'));
  await waitFor(() => hasText('Preview unavailable'));
  expect(button('Remove member').disabled).toBe(true);
  expect(removed).toBe(false);
  previewAvailable = true;
  click(button('Retry'));
  await waitFor(() => hasText('Loses access') && hasText('Changes from write to watch'));
  click(button('Cancel'));
  expect(removed).toBe(false);
  click(button('Remove Alex Morgan'));
  await waitFor(() => !button('Remove member').disabled);
  click(button('Remove member'));
  await waitFor(
    () => removed && document.querySelector('[aria-label="Remove Alex Morgan"]') === null,
  );
  expect(app.requests).toContainEqual({
    method: 'DELETE',
    path: `${path}/${design.id}/members/${design.members[0]!.id}`,
    body: {},
  });
});

it('adds a team with watch access from the session People section', async () => {
  localStorage.setItem('shell.sidePanelOpen', 'true');
  const sessionRoute = sharedSessionPath('owner');
  const sharing = resourceTeamsPath('session', sessionRoute.split('/').at(-1)!);
  const design = teamDirectory.teams[0]!;
  let shared = false;
  const app = await renderApp({
    route: sessionRoute,
    respond: ({ method, pathname }) => {
      if (pathname !== sharing) return undefined;
      if (method === 'PUT') {
        shared = true;
        return noContent();
      }
      const { id, name } = design;
      return json(200, {
        canManage: true,
        candidates: [{ id, name }],
        grants: shared ? [{ id, name, access: 'watch' }] : [],
        via: [],
      });
    },
  });
  await waitFor(() => hasText('Add team'));
  click(button('Add team'));
  click(button('Design'));
  await waitFor(
    () => hasText('Watch') && document.querySelector('[aria-label="Remove team Design"]') !== null,
  );
  expect(app.requests).toContainEqual({
    method: 'PUT',
    path: sharing,
    body: { teamId: design.id, access: 'watch' },
  });
});
