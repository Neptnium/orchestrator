// @vitest-environment jsdom
import { PROJECT_REPOSITORY_OPTIONS_PATH } from '@app/protocol';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { field, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click, focused, press } from '../../../test/dom';
import { error } from '../../../test/fixtures/v2/responses';
import {
  connectedRepository,
  projectAccessMock,
  projectCreationMock,
  projectRepositoryOptions,
  projectRepositoryUrl,
} from '../../../test/fixtures/v2/projects/creation';
import { settingsUrl } from '../../../test/fixtures/v2/project-settings/data';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function button(label: string): HTMLButtonElement {
  return named<HTMLButtonElement>('[role="dialog"] button', label)!;
}

async function openProjectDialog(): Promise<HTMLFormElement> {
  click(await waitFor(() => named<HTMLButtonElement>('nav button', 'Add project')));
  return waitFor(() => document.querySelector<HTMLFormElement>('[role="dialog"] form'));
}

function setRepositoryUrl(): void {
  typeInto(field('Repository')!, projectRepositoryUrl);
}

it('creates from a connected repository with an automatic branch and More options closed', async () => {
  const app = await renderApp({ route: '/', mock: projectCreationMock });
  await openProjectDialog();
  expect(focused()).toBe(field('Repository'));
  const source = await waitFor(() =>
    document.querySelector<HTMLSelectElement>('[role="dialog"] select'),
  );
  const [option] = projectRepositoryOptions;
  act(() => {
    source.value = option!.connectionId;
    source.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const repository = field('Repository full name')!;
  const choices = document.getElementById(repository.getAttribute('list')!);
  expect(Array.from(choices!.querySelectorAll('option'), ({ value }) => value)).toContain(
    connectedRepository,
  );
  typeInto(repository, connectedRepository);
  expect(field('Name')?.value).toBe('web-client');
  expect(field('Default branch (optional)')?.placeholder).toBe('Automatic');
  expect(button('More options').getAttribute('aria-expanded')).toBe('false');
  click(button('Create project'));

  const request = await waitFor(() =>
    app.requests.find(({ method, path }) => method === 'POST' && path === '/api/projects'),
  );
  expect(request.body).toMatchObject({
    name: 'web-client',
    repoUrl: `${option!.repositoryOrigin}/${connectedRepository}`,
    repositories: [
      {
        connectionId: option!.connectionId,
        repoUrl: `${option!.repositoryOrigin}/${connectedRepository}`,
        primary: true,
      },
    ],
  });
  expect(request.body).not.toHaveProperty('defaultBranch');
  expect(request.body).not.toHaveProperty('visibility');
});

it('submits name and branch overrides and the expanded optional fields', async () => {
  const app = await renderApp({ route: '/' });
  const form = await openProjectDialog();
  setRepositoryUrl();
  typeInto(field('Name')!, 'Private project');
  typeInto(field('Default branch (optional)')!, 'develop');
  expect(field('Branch prefix')?.closest('[hidden]')).not.toBeNull();
  click(button('More options'));
  expect(field('Branch prefix')?.closest('[hidden]')).toBeNull();
  const organizationRadio = form.querySelector<HTMLInputElement>('input[value="public"]')!;
  expect(
    document.getElementById(organizationRadio.getAttribute('aria-labelledby')!)?.textContent,
  ).toBe('Everyone in the organization');
  expect(organizationRadio.checked).toBe(true);
  click(form.querySelector<HTMLInputElement>('input[value="private"]')!);
  click(form.querySelector<HTMLInputElement>('input[value="#22a6a1"]')!);
  typeInto(field('Workspace folder (optional)')!, 'web');
  typeInto(field('Branch prefix')!, 'tasks');
  click(button('Add repository'));
  const [, extra] = form.querySelectorAll<HTMLInputElement>('input[type="url"]');
  typeInto(extra!, 'https://git.example.com/platform/shared-api.git');
  click(form.querySelectorAll<HTMLInputElement>('input[name="primary-repository"]')[1]!);
  expect(field('Name')?.value).toBe('Private project');
  click(button('Create project'));

  const request = await waitFor(() =>
    app.requests.find(({ method, path }) => method === 'POST' && path === '/api/projects'),
  );
  expect(request.body).toEqual({
    name: 'Private project',
    color: '#22a6a1',
    visibility: 'private',
    repoUrl: 'https://git.example.com/platform/shared-api.git',
    branchPrefix: 'tasks',
    repositories: [
      {
        repoUrl: projectRepositoryUrl,
        defaultBranch: 'develop',
        folderName: 'web',
        primary: false,
      },
      { repoUrl: 'https://git.example.com/platform/shared-api.git', primary: true },
    ],
  });
});

it.each([
  ['Workspace folder (optional)', 'nested/folder'],
  ['Branch prefix', 'INVALID PREFIX'],
])('opens More options and focuses the invalid %s', async (label, value) => {
  const app = await renderApp({ route: '/' });
  await openProjectDialog();
  setRepositoryUrl();
  click(button('More options'));
  const invalid = field(label)!;
  typeInto(invalid, value);
  click(button('More options'));
  expect(invalid.closest('[hidden]')).not.toBeNull();
  click(button('Create project'));
  expect(button('More options').getAttribute('aria-expanded')).toBe('true');
  expect(invalid.getAttribute('aria-invalid')).toBe('true');
  expect(focused()).toBe(invalid);
  expect(app.requests.some(({ method }) => method === 'POST')).toBe(false);
});

it('opens More options and focuses the invalid additional checkout', async () => {
  await renderApp({ route: '/' });
  const form = await openProjectDialog();
  setRepositoryUrl();
  click(button('More options'));
  click(button('Add repository'));
  const [first, second] = form.querySelectorAll<HTMLInputElement>('input[type="url"]');
  typeInto(second!, 'http://git.example.com/platform/shared-api.git');
  click(form.querySelectorAll<HTMLInputElement>('input[name="primary-repository"]')[1]!);
  click(button('More options'));
  click(button('Create project'));

  expect(button('More options').getAttribute('aria-expanded')).toBe('true');
  expect(first?.getAttribute('aria-invalid')).toBeNull();
  expect(second?.getAttribute('aria-invalid')).toBe('true');
  expect(focused()).toBe(second);
});

it('focuses and describes an invalid repository without opening More options', async () => {
  const app = await renderApp({ route: '/' });
  await openProjectDialog();
  typeInto(field('Repository')!, 'http://git.example.com/platform/web-client.git');
  click(button('Create project'));

  const repository = field('Repository')!;
  expect(focused()).toBe(repository);
  expect(repository.getAttribute('aria-invalid')).toBe('true');
  expect(document.getElementById(repository.getAttribute('aria-describedby')!)?.textContent).toBe(
    'Enter a valid HTTPS repository URL or full name.',
  );
  expect(button('More options').getAttribute('aria-expanded')).toBe('false');
  expect(app.requests.some(({ method }) => method === 'POST')).toBe(false);
});

it('keeps URL entry available when the connected repositories request fails and restores focus on Escape', async () => {
  await renderApp({
    route: '/',
    mock: projectCreationMock,
    respond: ({ pathname }) =>
      pathname === PROJECT_REPOSITORY_OPTIONS_PATH
        ? error(503, 'Unavailable', 'Repositories are unavailable')
        : undefined,
  });
  const trigger = await waitFor(() => named<HTMLButtonElement>('nav button', 'Add project'));
  trigger.focus();
  const form = await openProjectDialog();
  await waitFor(() =>
    form.textContent.includes('Connected repositories are unavailable. Enter a repository URL.'),
  );
  setRepositoryUrl();
  expect(field('Name')?.value).toBe('web-client');
  press(form, 'Escape');
  await waitFor(() => !form.isConnected);
  expect(focused()).toBe(trigger);
});

it('offers Cancel as the only dismiss button and returns focus when cancelled', async () => {
  await renderApp({ route: '/' });
  const trigger = await waitFor(() => named<HTMLButtonElement>('nav button', 'Add project'));
  trigger.focus();
  const form = await openProjectDialog();

  expect(named('[role="dialog"] button', 'Close')).toBeNull();
  const cancel = button('Cancel');
  expect(cancel.disabled).toBe(false);
  click(cancel);
  await waitFor(() => !form.isConnected);
  expect(focused()).toBe(trigger);
});

it('uses the organization audience and private labels in Project settings Access', async () => {
  await renderApp({ route: `${settingsUrl()}&settingsTab=access`, mock: projectAccessMock });
  const organizationRadio = await waitFor(() =>
    document.querySelector<HTMLInputElement>('[role="dialog"] input[value="public"]'),
  );
  expect(
    document.getElementById(organizationRadio.getAttribute('aria-labelledby')!)?.textContent,
  ).toBe('Everyone in the organization');
  expect(organizationRadio.checked).toBe(true);
  const privateRadio = document.querySelector<HTMLInputElement>(
    '[role="dialog"] input[value="private"]',
  );
  expect(document.getElementById(privateRadio!.getAttribute('aria-labelledby')!)?.textContent).toBe(
    'Private',
  );
});
