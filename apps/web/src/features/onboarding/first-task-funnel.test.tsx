// @vitest-environment jsdom
import {
  AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  ONBOARDING_DISMISS_PATH,
  ONBOARDING_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
} from '@app/protocol';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { field, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click, focused } from '../../../test/dom';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';
import { error, json } from '../../../test/fixtures/v2/responses';
import { EXAMPLE_TASK } from './example-task';
import { onboardingSamples } from './fixtures';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const action = (label: string) => waitFor(() => named('main a, main button', label));
const funnel = () => document.querySelector('[aria-labelledby="first-task-title"]');

it('opens the existing project dialog and refreshes readiness when it closes', async () => {
  let created = false;
  await renderApp({
    route: '/',
    mock: { organizationAccount: organizationAccount('owner', true) },
    respond: ({ method, pathname }) =>
      method === 'GET' && pathname === ONBOARDING_PATH
        ? json(200, created ? onboardingSamples.noRepository : onboardingSamples.fresh)
        : undefined,
  });
  click(await action('Create project'));
  await waitFor(() => document.querySelector('[role="dialog"]'));
  created = true;
  click(await waitFor(() => named('[role="dialog"] button', 'Cancel')));
  await action('Open source control');
});

it('links an instance admin to source control when repository access is missing', async () => {
  const { router } = await renderApp({ route: '/', mock: { onboarding: 'noRepository' } });
  click(await action('Open source control'));
  await waitFor(() => router.state.location.pathname === SOURCE_CONTROL_SETTINGS_PAGE_PATH);
  expect(funnel()).toBeNull();
});

it('links an invited member to their agent accounts', async () => {
  const { router } = await renderApp({
    route: '/',
    mock: { onboarding: 'noAgent', organizationAccount: organizationAccount('member') },
  });
  click(await action('Open agent accounts'));
  await waitFor(() => router.state.location.pathname === AGENT_ACCOUNTS_SETTINGS_PAGE_PATH);
  expect(funnel()).toBeNull();
});

it('tells a member without a visible project who can give them access', async () => {
  await renderApp({
    route: '/',
    mock: { onboarding: 'noProjectAccess', organizationAccount: organizationAccount('member') },
  });
  const skip = await action('Skip');
  expect(funnel()?.textContent).toContain('Ask an organization owner or admin');
  expect(funnel()?.contains(skip)).toBe(true);
  expect(funnel()?.querySelectorAll('button, a')).toHaveLength(1);
});

it('shows only unfinished steps after a task has already run', async () => {
  await renderApp({
    route: '/',
    respond: ({ pathname }) =>
      pathname === ONBOARDING_PATH
        ? json(200, {
            dismissed: false,
            steps: {
              project: { status: 'done' },
              repository: { status: 'done' },
              agent: {
                status: 'blocked',
                reason: 'Connect an agent account so you can run a task.',
                action: 'agent_accounts',
              },
              task: { status: 'done' },
            },
          })
        : undefined,
  });

  await action('Open agent accounts');
  expect(funnel()?.querySelector('h2')?.textContent).toBe('Finish setup');
  const remaining = funnel()?.querySelectorAll('li');
  expect(remaining).toHaveLength(1);
  expect(remaining?.[0]?.textContent).toContain('Connect an agent account');
});

it('offers a first task when repository access is unverified', async () => {
  const hint = 'Public repositories need no connection. Private repositories need a grant.';
  await renderApp({
    route: '/',
    respond: ({ pathname }) =>
      pathname === ONBOARDING_PATH
        ? json(200, {
            dismissed: false,
            steps: {
              project: { status: 'done' },
              repository: { status: 'blocked', reason: hint },
              agent: { status: 'done' },
              task: { status: 'next', action: 'start_task' },
            },
          })
        : undefined,
  });

  await action('Skip');
  expect(funnel()?.querySelector('[aria-current="step"]')?.textContent).toBe('Start a task');
  expect(funnel()?.textContent).toContain(hint);
  expect(funnel()?.textContent).not.toContain('Get repository access');
  expect(await action('Draft a task')).toBeTruthy();
});

it('opens an editable example in New Chat without sending it', async () => {
  const { router, requests } = await renderApp({ route: '/', mock: { onboarding: 'ready' } });
  click(await action('Draft a task'));
  const prompt = await waitFor(() => field<HTMLTextAreaElement>('Message'));
  expect(router.state.location.pathname).toBe('/chat/new');
  expect(prompt.value).toBe(EXAMPLE_TASK);
  typeInto(prompt, 'Review the acceptance criteria.');
  expect(prompt.value).toBe('Review the acceptance criteria.');
  expect(requests.some((request) => request.method === 'POST')).toBe(false);
  expect(funnel()).toBeNull();
});

it('replaces an existing draft when New Chat receives the example marker', async () => {
  const { router } = await renderApp({ route: '/chat/new' });
  const prompt = await waitFor(() => field<HTMLTextAreaElement>('Message'));
  typeInto(prompt, 'Existing draft');

  await act(() => router.navigate({ to: '/chat/new', state: { onboardingExample: true } }));

  expect(field<HTMLTextAreaElement>('Message')?.value).toBe(EXAMPLE_TASK);
});

it('persists Skip, restores focus, and stays dismissed when revisiting Home', async () => {
  const { router, requests } = await renderApp({ route: '/', mock: { onboarding: 'ready' } });
  const newSession = await action('New session');
  click(await action('Skip'));
  await waitFor(() => funnel() === null);
  expect(focused()).toBe(newSession);
  expect(
    requests.some(({ method, path }) => method === 'POST' && path === ONBOARDING_DISMISS_PATH),
  ).toBe(true);
  await act(() => router.navigate({ to: '/chat/new' }));
  await act(() => router.navigate({ to: '/' }));
  await action('New session');
  expect(requests.filter(({ path }) => path === ONBOARDING_PATH)).toHaveLength(1);
  expect(funnel()).toBeNull();
});

it('keeps Skip available for retry on a dismissal error', async () => {
  await renderApp({
    route: '/',
    mock: { onboarding: 'ready' },
    respond: ({ pathname }) =>
      pathname === ONBOARDING_DISMISS_PATH
        ? error(500, 'Internal server error', 'Could not save')
        : undefined,
  });
  click(await action('Skip'));
  await waitFor(() => named('[role="alert"]', 'Could not save your preference. Try again.'));
  expect(((await action('Skip')) as HTMLButtonElement).disabled).toBe(false);
});

it('omits the funnel and reuses readiness when all steps are done', async () => {
  const { router, requests } = await renderApp({ route: '/', mock: { onboarding: 'done' } });
  await waitFor(() => requests.some(({ path }) => path === ONBOARDING_PATH));
  await waitFor(() => funnel() === null);
  await act(() => router.navigate({ to: '/chat/new' }));
  await act(() => router.navigate({ to: '/' }));
  await action('New session');
  expect(requests.filter(({ path }) => path === ONBOARDING_PATH)).toHaveLength(1);
  expect(funnel()).toBeNull();
});
