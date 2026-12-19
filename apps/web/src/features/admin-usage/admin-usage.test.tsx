// @vitest-environment jsdom
import { BUDGETS_SETTINGS_PAGE_PATH, usageInsightsPath } from '@app/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click, render } from '../../../test/dom';
import { limitStatus } from '../../../test/fixtures/v2/admin-usage/fixtures';
import { composerSessionBySlug } from '../../../test/fixtures/v2/session/composer/data';
import { usageAlerts } from '../../../test/fixtures/v2/notifications/fixtures';
import { project } from '../../../test/fixtures/v2/shared/project';
import type { MockRequest } from '../../../test/fixtures/v2/contracts';
import {
  usageAccounts,
  usageMembers,
  usageProjects,
} from '../../../test/fixtures/v2/organization-usage/data';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { ApiRequestError } from '../../lib/http';
import { isUsageLimitRefusal, UsageLimitBanner } from './UsageLimitBanner';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const path = usageInsightsPath(team.id);
const alex = usageMembers[1];

/** Renders the usage page and records the insights queries and limit updates. */
async function renderUsage(
  role: 'owner' | 'admin' | 'member' = 'admin',
  mock: Parameters<typeof renderApp>[0]['mock'] = {},
  search = '',
) {
  const queries: URLSearchParams[] = [];
  const updates: MockRequest[] = [];
  const app = await renderApp({
    route: `${BUDGETS_SETTINGS_PAGE_PATH}${search}`,
    mock: { organizationAccount: organizationAccount(role), ...mock },
    respond: (request: MockRequest) => {
      if (request.pathname === path) queries.push(request.searchParams);
      if (request.method === 'PUT') updates.push(request);
      return undefined;
    },
  });
  return { app, queries, updates, last: () => queries.at(-1) };
}

function tab(name: string): HTMLElement {
  const found = named('[role="tab"]', name);
  if (found === null) throw new Error(`No tab named "${name}"`);
  return found;
}

function rows(): string[] {
  return Array.from(document.querySelectorAll('#usage-breakdown-table tbody th')).map(
    (cell) => cell.textContent,
  );
}

describe('organization usage page', () => {
  it('opens on the last 30 days with tiles, chart and the members table', async () => {
    const { last } = await renderUsage();
    await waitFor(() => document.querySelector('#usage-breakdown-table table'));
    expect(last()?.get('preset')).toBe('30d');
    expect(last()?.get('stackBy')).toBe('provider');
    for (const tile of ['Tokens', 'Cache', 'Estimated cost', 'Turns', 'Sessions', 'Active members'])
      expect(hasText(tile)).toBe(true);
    expect(document.querySelector('svg[role="img"][aria-label^="Usage per day"]')).not.toBeNull();
    expect(rows().join('|')).toContain('Alex Moreau');
    expect(hasText('2026-11-12 to 2026-12-11')).toBe(true);
  });

  it('changes the period, the stacking and the table', async () => {
    const { last } = await renderUsage();
    await waitFor(() => document.querySelector('#usage-breakdown-table table'));
    click(tab('7 days'));
    await waitFor(() => last()?.get('preset') === '7d');
    click(tab('Model'));
    await waitFor(() => last()?.get('stackBy') === 'model');
    click(tab('Agent accounts'));
    await waitFor(() => document.querySelector('[data-usage-plan]'));
    expect(rows().join('|')).toContain('Team Max');
    click(tab('Custom'));
    const from = await waitFor(() =>
      document.querySelector<HTMLInputElement>('input[type="date"]'),
    );
    typeInto(from, '2026-12-20');
    await waitFor(() => named('[role="alert"]', 'The start date is after the end date.'));
    // The rows shown belong to the previous selection: no export.
    expect(button('Export CSV').disabled).toBe(true);
    typeInto(from, '2026-12-01');
    await waitFor(() => last()?.get('from') === '2026-12-01');
    await waitFor(() => !button('Export CSV').disabled);
  });

  it('drills down from a member and clears the filter', async () => {
    const { last } = await renderUsage();
    await waitFor(() => document.querySelector('#usage-breakdown-table table'));
    click(button('Alex Moreau'));
    await waitFor(() => last()?.get('memberId') === alex.id);
    expect(tab('Projects').getAttribute('aria-selected')).toBe('true');
    click(button('Clear filters'));
    await waitFor(() => last()?.get('memberId') === null);
  });

  it('pre-selects the member of ?member= and ignores unknown or malformed ids', async () => {
    const { queries } = await renderUsage('admin', {}, `?member=${alex.id}`);
    await waitFor(() => document.querySelector('#usage-breakdown-table table'));
    expect(queries[0]?.get('memberId')).toBe(alex.id);
    const member = Array.from(document.querySelectorAll('label'))
      .find((label) => label.querySelector('span')?.textContent === 'Member')
      ?.querySelector('select');
    expect(member?.value).toBe(alex.id);
    cleanup();

    const unknown = '00000001-0000-4000-8000-0000000000ff';
    const other = await renderUsage('admin', {}, `?member=${unknown}`);
    await waitFor(() => other.last()?.get('memberId') === null);
    expect(other.queries[0]?.get('memberId')).toBe(unknown);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    cleanup();

    const malformed = await renderUsage('admin', {}, '?member=not-an-id');
    await waitFor(() => document.querySelector('#usage-breakdown-table table'));
    expect(malformed.queries.every((query) => query.get('memberId') === null)).toBe(true);
  });

  it('names and links only the sessions the viewer may open', async () => {
    await renderUsage();
    await waitFor(() => document.querySelector('#usage-breakdown-table table'));
    click(tab('Top sessions'));
    await waitFor(() => rows().some((name) => name.includes('Private chat')));
    const links = Array.from(
      document.querySelectorAll<HTMLAnchorElement>('#usage-breakdown-table tbody a'),
    );
    expect(links.map((link) => link.textContent)).not.toContain('Private chat');
    expect(links.length).toBe(rows().length - 1);
  });

  it('shows the month forecast, over-limit forecasts and spikes', async () => {
    await renderUsage();
    await waitFor(() => document.querySelector('#usage-breakdown-table table'));
    const tile = Array.from(document.querySelectorAll('li')).find((item) =>
      item.textContent.startsWith('Month forecast'),
    );
    expect(tile?.textContent).toMatch(
      /^Month forecast[\d.]+[KM].* so far \+ .* a day × 20 days · \$/,
    );
    expect(tile?.getAttribute('title')).toMatch(/average of the last 7 full days/);
    click(tab('Agent accounts'));
    await waitFor(() => document.querySelector('[data-usage-plan]'));
    const row = (name: string) =>
      Array.from(document.querySelectorAll('#usage-breakdown-table tbody tr')).find((tr) =>
        tr.querySelector('th')?.textContent.includes(name),
      );
    // The API key's pace passes its $25 a month: warning tone.
    expect(row('Team API key')?.querySelector('[data-usage-forecast]')?.textContent).toBe(
      '$43.20 of $25.00 (over the limit)',
    );
    expect(row('Team API key')?.querySelector('[data-usage-forecast="over"]')).not.toBeNull();
    // The Codex bot spikes today; a scope without a monthly limit shows its forecast alone.
    expect(row('Codex review bot')?.querySelector('[data-usage-spike]')).not.toBeNull();
    expect(row('Team Max')?.querySelector('[data-usage-spike]')).toBeNull();
    expect(row('Codex review bot')?.querySelector('[data-usage-forecast]')?.textContent).toBe(
      '3M tokens',
    );
    expect(hasText('forecast $43.20 of $25.00')).toBe(true);
  });

  it('opens on the account or project of an alert link', async () => {
    const account = usageAccounts[1]?.id ?? '';
    const linked = await renderUsage('admin', {}, `?account=${account}`);
    await waitFor(() => document.querySelector('#usage-breakdown-table table'));
    expect(linked.queries[0]?.get('accountId')).toBe(account);
    cleanup();
    const project = usageProjects[0].id;
    const other = await renderUsage('admin', {}, `?project=${project}`);
    await waitFor(() => document.querySelector('#usage-breakdown-table table'));
    expect(other.queries[0]?.get('projectId')).toBe(project);
    cleanup();
    const unknown = '00000001-0000-4000-8000-0000000000fe';
    const dropped = await renderUsage('admin', {}, `?account=${unknown}`);
    await waitFor(() => dropped.last()?.get('accountId') === null);
  });

  it('sorts a table by a column', async () => {
    await renderUsage();
    await waitFor(() => document.querySelector('#usage-breakdown-table table'));
    const header = () => named('th', 'Member');
    const sortButton = () => {
      const found = header()?.querySelector('button');
      if (found == null) throw new Error('Missing Member header button');
      return found;
    };
    click(sortButton());
    await waitFor(() => header()?.getAttribute('aria-sort') === 'ascending');
    expect(rows()[0]).toContain('Alex Moreau');
    click(sortButton());
    await waitFor(() => header()?.getAttribute('aria-sort') === 'descending');
    expect(rows()[0]).toContain('Sam Rivera');
  });

  it('edits a member limit inline and saves it', async () => {
    const { updates } = await renderUsage();
    await waitFor(() => document.querySelector('#usage-breakdown-table table'));
    expect(hasText('87% of 400K tokens a day')).toBe(true);
    click(button('Edit limits of Alex Moreau'));
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'));
    const daily = dialog.querySelector<HTMLInputElement>('input[name="dailyTokens"]');
    if (daily === null) throw new Error('Missing daily tokens field');
    typeInto(daily, '600000');
    const save = Array.from(dialog.querySelectorAll('button')).find(
      (candidate) => candidate.textContent === 'Save limits',
    );
    if (save === undefined) throw new Error('Missing Save limits');
    click(save);
    await waitFor(() => updates.length === 1);
    expect(updates[0]?.pathname).toMatch(new RegExp(`/limits/member/${alex.id}$`));
    expect(updates[0]?.body).toMatchObject({ dailyTokens: 600000, softPercent: 80 });
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
  });

  it('closes the limit dialog with Cancel without saving', async () => {
    const { updates } = await renderUsage();
    await waitFor(() => document.querySelector('#usage-breakdown-table table'));
    click(button('Edit limits of Alex Moreau'));
    await waitFor(() => document.querySelector('[role="dialog"]'));
    click(button('Cancel'));
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    expect(updates).toEqual([]);
  });

  it('hides limit editing from viewers who cannot manage budgets', async () => {
    const { queries } = await renderUsage('member');
    await waitFor(() => hasText('Organization admins and owners can view usage and limits.'));
    expect(queries).toEqual([]);
  });

  it('shows an error with a retry and an empty state', async () => {
    await renderUsage('admin', { usageInsights: 'error' });
    await waitFor(() =>
      named('[role="alert"]', 'Could not load usage: The usage report is temporarily unavailable'),
    );
    expect(button('Retry')).toBeDefined();
    cleanup();
    await renderUsage('admin', { usageInsights: 'empty' });
    await waitFor(() => document.querySelector('[data-usage-empty]'));
    expect(hasText('No usage in this period.')).toBe(true);
  });
});

describe('usage alerts', () => {
  it('open the usage page filtered on their scope from the notification centre', async () => {
    const queries: URLSearchParams[] = [];
    const { router } = await renderApp({
      route: `/projects/${project.id}/board`,
      mock: { organizationAccount: organizationAccount('admin'), notifications: 'usage' },
      respond: (request: MockRequest) => {
        if (request.pathname === path) queries.push(request.searchParams);
        return undefined;
      },
    });
    const bell = await waitFor(() =>
      document.querySelector<HTMLButtonElement>('button[aria-label^="Notifications"]'),
    );
    click(bell);
    const [forecast] = usageAlerts;
    if (forecast === undefined) throw new Error('Missing usage alert');
    const group = document.querySelector<HTMLButtonElement>(
      `button[data-notification-row="${forecast.id}"]`,
    );
    if (group !== null) click(group);
    const link = await waitFor(() =>
      document.querySelector<HTMLAnchorElement>(`a[data-notification-row="${forecast.id}"]`),
    );
    expect(link.getAttribute('href')).toBe(
      `${BUDGETS_SETTINGS_PAGE_PATH}?account=${usageAccounts[1]?.id ?? ''}`,
    );
    click(link);
    await waitFor(() => router.state.location.pathname === BUDGETS_SETTINGS_PAGE_PATH);
    await waitFor(() => queries.at(-1)?.get('accountId') === usageAccounts[1]?.id);
  });
});

describe('usage alert links on an open usage page', () => {
  it('apply the linked scope without leaving the page', async () => {
    const { app, last } = await renderUsage();
    await waitFor(() => document.querySelector('#usage-breakdown-table table'));
    expect(last()?.get('accountId')).toBeNull();
    const account = usageAccounts[1]?.id ?? '';
    await act(async () => {
      await app.router.navigate({ href: `${BUDGETS_SETTINGS_PAGE_PATH}?account=${account}` });
    });
    await waitFor(() => last()?.get('accountId') === account);
    const project = usageProjects[0].id;
    await act(async () => {
      await app.router.navigate({ href: `${BUDGETS_SETTINGS_PAGE_PATH}?project=${project}` });
    });
    await waitFor(() => last()?.get('projectId') === project && last()?.get('accountId') === null);
  });
});

describe('a send refused on a usage limit', () => {
  it('is said once, by the banner, with the reset in the viewer time zone', async () => {
    const session = composerSessionBySlug('composer-codex').detail;
    // The status endpoint reports the same exceeded limit, as the server would.
    await renderApp({
      route: `/sessions/${session.id}`,
      mock: { usageLimitBanner: 'exceeded' },
      respond: ({ method, pathname }) =>
        method === 'POST' && pathname.endsWith('/prompts')
          ? {
              status: 429,
              contentType: 'application/json',
              body: JSON.stringify({
                statusCode: 429,
                error: 'Too Many Requests',
                message:
                  'The agent account "Team API key" daily token limit (1,000,000) has been reached. It resets at 2099-12-20 00:00 UTC.',
                code: 'budget_exhausted',
                scope: 'agent_account',
                scopeId: '00000001-0000-4000-8000-0000000000bb',
                label: 'Team API key',
                window: 'day',
                unit: 'tokens',
                limit: 1_000_000,
                resetsAt: '2099-12-20T00:00:00Z',
              }),
            }
          : undefined,
    });
    const box = await waitFor(() => document.querySelector<HTMLTextAreaElement>('textarea'));
    typeInto(box, 'One more change');
    const send = await waitFor(
      () =>
        named<HTMLButtonElement>('button', 'Send') ?? named<HTMLButtonElement>('button', 'Queue'),
    );
    click(send);
    const banner = await waitFor(() => document.querySelector('[data-usage-limit-banner]'));
    expect(banner.textContent).toContain(
      'The agent account "Team API key" daily limit of 1M tokens is reached: new messages are refused until',
    );
    await waitFor(() => !document.body.textContent.includes('Sending'));
    expect(document.querySelectorAll('[data-usage-limit-banner]')).toHaveLength(1);
    expect(document.body.textContent).not.toContain('Sending failed');
    expect(document.body.textContent).not.toContain('00:00 UTC');
  });
});

describe('usage limit banner', () => {
  /** Renders the banner; `pending` keeps the status request waiting. */
  function renderBanner(body: unknown, refusal: unknown = null) {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        body === 'pending'
          ? new Promise<Response>(() => undefined)
          : Promise.resolve(
              new Response(JSON.stringify(body), {
                headers: { 'content-type': 'application/json' },
              }),
            ),
      ),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <UsageLimitBanner sessionId="00000001-0000-4000-8000-000000000001" refusal={refusal} />
      </QueryClientProvider>,
    );
  }

  it('warns near a limit and names the exceeded one', async () => {
    renderBanner(limitStatus('warning'));
    const banner = await waitFor(() => document.querySelector('[data-usage-limit-banner]'));
    expect(banner.textContent).toContain(
      'The agent account "Team API key" daily limit of 1M tokens is 86% used.',
    );
    cleanup();
    renderBanner(limitStatus('exceeded'));
    const exceeded = await waitFor(() => document.querySelector('[data-usage-limit-banner]'));
    expect(exceeded.textContent).toContain('is reached: new messages are refused until');
  });

  const refusal = new ApiRequestError(
    'The agent account "Shared key" daily token limit (1,000) has been reached. It resets at 2026-12-20 00:00 UTC.',
    429,
    {
      code: 'budget_exhausted',
      scope: 'agent_account',
      scopeId: '00000001-0000-4000-8000-0000000000bb',
      label: 'Shared key',
      window: 'day',
      unit: 'tokens',
      limit: 1000,
      resetsAt: '2099-12-20T00:00:00Z',
    },
  );

  it('shows a refused message once, with the reset in the viewer time zone', async () => {
    // Until a status fetched after the refusal arrives, the refusal speaks.
    renderBanner('pending', refusal);
    const banner = await waitFor(() => document.querySelector('[data-usage-limit-banner]'));
    const reset = new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date('2099-12-20T00:00:00Z'));
    expect(banner.textContent).toBe(
      `The agent account "Shared key" daily limit of 1K tokens is reached: new messages are refused until ${reset}.`,
    );
    expect(banner.textContent).not.toContain('UTC');
    cleanup();
    // The status reading the same exceeded limit does not add a second message.
    renderBanner(limitStatus('exceeded'), refusal);
    await waitFor(() => document.querySelector('[data-usage-limit-banner]'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.querySelectorAll('[data-usage-limit-banner]')).toHaveLength(1);
  });

  it('lets a fresh status replace a previous refusal, and drops an expired one', async () => {
    // The limit was raised or reset since: the status lists nothing any more.
    renderBanner({ limits: [] }, refusal);
    await waitFor(() => document.querySelector('[data-usage-limit-banner]') === null);
    cleanup();
    const expired = new ApiRequestError('Refused', 429, {
      ...(refusal.body as Record<string, unknown>),
      resetsAt: '2020-01-01T00:00:00Z',
    });
    renderBanner('pending', expired);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.querySelector('[data-usage-limit-banner]')).toBeNull();
  });

  it('recognizes usage limit refusals only', () => {
    expect(isUsageLimitRefusal(refusal)).toBe(true);
    expect(isUsageLimitRefusal(new ApiRequestError('Busy', 429, { code: 'quota_exhausted' }))).toBe(
      false,
    );
    expect(isUsageLimitRefusal(new Error('network'))).toBe(false);
    expect(isUsageLimitRefusal(null)).toBe(false);
  });

  it('renders nothing without a warned limit', async () => {
    renderBanner({ limits: [] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.querySelector('[data-usage-limit-banner]')).toBeNull();
  });
});
