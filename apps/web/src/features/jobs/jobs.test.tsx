// @vitest-environment jsdom
import { agentJobsPath } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { sampleJobs } from '../../../test/fixtures/v2/jobs/data';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { error, json } from '../../../test/fixtures/v2/responses';
import { fixtureId } from '../../../test/fixtures/v2/shared/ids';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const member = { organizationAccount: organizationAccount('member') };

function list() {
  return document.querySelector('[role="list"][aria-label="Jobs"]');
}

function rows() {
  return [...(list()?.querySelectorAll('[role="listitem"]') ?? [])].filter(
    (item) => item.querySelector('h2') === null,
  );
}

function select(label: string, value: string) {
  const control = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  if (control === null) throw new Error(`Missing select ${label}`);
  control.value = value;
  control.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('jobs page', () => {
  it('groups the jobs by state with counts and shows the sidebar count', async () => {
    await renderApp({ route: '/jobs', mock: member });
    await waitFor(() => list() !== null);
    for (const heading of ['Running', 'Waiting for a human', 'Queued', 'Automations', 'Reviews']) {
      expect(
        [...document.querySelectorAll('h2')].some(
          (element) => element.firstChild?.textContent === heading,
        ),
        heading,
      ).toBe(true);
    }
    expect(rows()).toHaveLength(sampleJobs.length);
    expect(hasText('Run the payments test suite')).toBe(true);
    await waitFor(() => named('a', 'Jobs, 6 running or waiting') !== null);
    const cards = document.querySelectorAll('[aria-label="Job groups"] button');
    expect([...cards].map((card) => card.textContent)).toEqual([
      'Running3',
      'Waiting3',
      'Queued1',
      'Automations2',
      'Reviews1',
    ]);
  });

  it('filters by group, agent, project, person and search', async () => {
    await renderApp({ route: '/jobs', mock: member });
    await waitFor(() => list() !== null);
    click(button('Waiting3'));
    expect(rows()).toHaveLength(3);
    click(button('Clear filters'));
    expect(rows()).toHaveLength(sampleJobs.length);

    select('Agent', 'codex');
    await waitFor(() => rows().length === 2);
    select('Agent', '');
    select('Person', fixtureId(1, 801));
    await waitFor(() => rows().length === 2);
    select('Person', '');
    const search = document.querySelector<HTMLInputElement>('input[aria-label="Search jobs"]');
    if (search === null) throw new Error('Missing search');
    typeInto(search, 'flaky report');
    await waitFor(() => rows().length === 1);
    expect(hasText('Hourly flaky test report')).toBe(true);
    typeInto(search, 'nothing like this');
    await waitFor(() => hasText('No job matches these filters.'));
  });

  it('offers only the actions the caller may take, through the existing routes', async () => {
    const app = await renderApp({
      route: '/jobs',
      mock: member,
      respond: ({ method, pathname }) => {
        if (method === 'POST' && pathname.endsWith('/cancel')) {
          return json(202, { commandId: fixtureId(4, 900) });
        }
        if (method === 'DELETE' && pathname.includes('/prompts/')) {
          return error(409, 'Conflict', 'The prompt already started.');
        }
        if (method === 'PATCH' && pathname.startsWith('/api/automations/')) {
          return error(403, 'Forbidden', 'Only admins can pause automations.');
        }
        return undefined;
      },
    });
    await waitFor(() => list() !== null);
    const stop = (title: string) => named('button', `Stop the turn: ${title}`);
    expect(stop('pay-482-idempotency')).not.toBeNull();
    expect(stop('deps/stripe-go-v82')).toBeNull();
    expect(named('button', 'Pause the automation: Hourly flaky test report')).toBeNull();
    expect(
      document.querySelectorAll('button[aria-label^="Stop the turn"]').length +
        document.querySelectorAll('button[aria-label^="Cancel the queued prompt"]').length +
        document.querySelectorAll('button[aria-label^="Pause the automation"]').length,
    ).toBe(sampleJobs.filter(({ actions }) => Object.values(actions).some(Boolean)).length);

    click(stop('pay-482-idempotency')!);
    await waitFor(() =>
      app.requests.some(
        ({ method, path }) =>
          method === 'POST' && path === `/api/sessions/${sampleJobs[0]!.sessionId!}/cancel`,
      ),
    );
    click(document.querySelector<HTMLElement>('button[aria-label^="Cancel the queued prompt"]')!);
    await waitFor(() => hasText('The prompt already started.'));
    expect(app.requests).toContainEqual(
      expect.objectContaining({
        method: 'DELETE',
        path: `/api/sessions/${sampleJobs[0]!.sessionId!}/prompts/${fixtureId(4, 801)}`,
      }),
    );
    click(named('button', 'Pause the automation: Nightly dependency triage')!);
    await waitFor(() => hasText('Only admins can pause automations.'));
    expect(app.requests).toContainEqual({
      method: 'PATCH',
      path: `/api/automations/${fixtureId(7, 801)}`,
      body: { enabled: false },
    });
  });

  it('opens a merge request in the session pull request view', async () => {
    await renderApp({ route: '/jobs', mock: member });
    await waitFor(() => list() !== null);
    const open = named<HTMLAnchorElement>(
      'a',
      'Open the pull request: #94 Make payment retries idempotent',
    );
    expect(open?.getAttribute('href')).toBe(`/sessions/${fixtureId(2, 806)}/pull/94`);
    expect(named('a', '#94 Make payment retries idempotent')?.getAttribute('href')).toBe(
      `/sessions/${fixtureId(2, 806)}/pull/94`,
    );
    expect(hasText('Asks to squash and merge: tests pass on staging')).toBe(true);
  });

  it('renders a thousand running turns without mounting them all', async () => {
    await renderApp({ route: '/jobs', mock: { ...member, jobs: 'many' } });
    await waitFor(() => list() !== null);
    const items = list()!.querySelectorAll('[role="listitem"]');
    expect(items.length).toBeGreaterThan(5);
    expect(items.length).toBeLessThan(60);
    expect(items[0]?.getAttribute('aria-setsize')).toBe(String(1000 + sampleJobs.length + 5));
  });

  it('shows the empty and error states', async () => {
    await renderApp({ route: '/jobs', mock: { ...member, jobs: 'empty' } });
    await waitFor(() => hasText('No agent is working right now.'));
    cleanup();
    await renderApp({
      route: '/jobs',
      mock: member,
      respond: ({ pathname }) =>
        pathname === agentJobsPath(team.id)
          ? error(500, 'Error', 'Jobs are unavailable.')
          : undefined,
    });
    await waitFor(() => hasText('Jobs are unavailable.'));
    expect(button('Retry')).not.toBeNull();
  });
});
