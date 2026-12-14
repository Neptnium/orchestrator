// @vitest-environment jsdom
import type { ProjectRepository, UpdateProjectRepository } from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import {
  buttonNamed,
  settingsDialog,
  settingsTitle,
} from '../../../test/fixtures/v2/project-settings/dom';
import { json } from '../../../test/fixtures/v2/responses';
import { project } from '../../../test/fixtures/v2/shared/project';
import { settingsHref } from './settings-url';

const front: ProjectRepository = {
  id: '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f',
  repoUrl: project.repoUrl,
  fullName: 'team/front',
  folderName: 'front',
  defaultBranch: 'main',
  defaultBranchAuto: true,
  primary: true,
  connectionId: null,
};
const back: ProjectRepository = {
  ...front,
  id: '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e60',
  repoUrl: 'https://git.example.com/team/back',
  fullName: 'team/back',
  folderName: 'back',
  primary: false,
};

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const pathname = `/projects/${project.id}`;
const repositoriesPath = `/api${pathname}/repositories`;
const route = settingsHref(
  { pathname: `${pathname}/board`, search: {}, hash: '' },
  { projectId: project.id, tab: 'repositories' },
);

it('adds a checkout, saves its folder and promotes it from Repositories', async () => {
  let repositories = [front];
  const app = await renderApp({
    route,
    mock: {
      organizationAccount: organizationAccount('admin'),
      sampleProject: { ...project, organizationId: team.id },
    },
    respond: ({ method, pathname: requestPath, body }) => {
      if (requestPath === '/api/projects/repository-options') return json(200, []);
      if (requestPath === repositoriesPath && method === 'POST') {
        repositories = [front, back];
        return json(201, back);
      }
      if (requestPath === `${repositoriesPath}/${back.id}` && method === 'PATCH') {
        const input = body as UpdateProjectRepository;
        const previous = repositories.find(({ id }) => id === back.id) ?? back;
        const updated = {
          ...previous,
          folderName: input.folderName ?? previous.folderName,
          defaultBranch: input.defaultBranch ?? previous.defaultBranch,
          defaultBranchAuto:
            input.defaultBranch === undefined
              ? previous.defaultBranchAuto
              : input.defaultBranch === null,
          primary: input.primary ?? previous.primary,
        };
        repositories = updated.primary ? [updated, { ...front, primary: false }] : [front, updated];
        return json(200, updated);
      }
      if (requestPath === repositoriesPath) return json(200, repositories);
      return undefined;
    },
  });
  const row = (repository: ProjectRepository) =>
    settingsDialog()?.querySelector<HTMLElement>(`[aria-label="${repository.fullName}"]`);
  const rowButton = (repository: ProjectRepository, name: string) =>
    Array.from(row(repository)?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent === name,
    );
  await waitFor(() => row(front));
  expect(settingsTitle()).toBe('Repositories');
  expect(row(front)?.textContent).toContain('Primary');
  expect(rowButton(front, 'Remove')).toBeUndefined();
  click(buttonNamed('Add repository'));
  const address = await waitFor(() =>
    settingsDialog()?.querySelector<HTMLInputElement>('input[type="url"]'),
  );
  typeInto(address, back.repoUrl);
  click(buttonNamed('Add repository'));
  await waitFor(() => row(back));
  click(rowButton(back, 'Edit')!);
  const folder = await waitFor(() => row(back)?.querySelector<HTMLInputElement>('input'));
  typeInto(folder, 'backend');
  click(rowButton(back, 'Save changes')!);
  await waitFor(() => row(back)?.textContent.includes('backend'));
  click(rowButton(back, 'Set primary')!);
  await waitFor(() => row(back)?.textContent.includes('Primary'));
  expect(app.requests).toContainEqual({
    method: 'POST',
    path: repositoriesPath,
    body: { repoUrl: back.repoUrl },
  });
  expect(app.requests).toContainEqual({
    method: 'PATCH',
    path: `${repositoriesPath}/${back.id}`,
    body: { primary: true },
  });
});

it('lists repositories without edit controls for an organization member', async () => {
  await renderApp({
    route,
    mock: {
      organizationAccount: organizationAccount('member'),
      sampleProject: { ...project, organizationId: team.id },
    },
    respond: ({ pathname: requestPath }) =>
      requestPath === repositoriesPath ? json(200, [front, back]) : undefined,
  });
  await waitFor(() => settingsDialog()?.querySelector('[aria-label="team/back"]'));
  expect(settingsDialog()?.textContent).not.toContain('Set primary');
  expect(settingsDialog()?.textContent).not.toContain('Add repository');
});
