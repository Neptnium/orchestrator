// @vitest-environment jsdom
import { BUDGETS_SETTINGS_PAGE_PATH, budgetUsagePath } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasText, named, renderApp, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import type { MockRequest } from '../../../test/fixtures/v2/contracts';
import { usageProjects } from '../../../test/fixtures/v2/organization-usage/data';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { error } from '../../../test/fixtures/v2/responses';
import { FIXTURE_NOW } from '../../../test/fixtures/v2/shared/ids';
import { initialUsageState, shiftMonth, usageSearchFor } from './usage-model';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

const path = budgetUsagePath(team.id);

/** Renders the usage page as an organization admin and records the report queries. */
async function renderUsage(mock: Parameters<typeof renderApp>[0]['mock'] = {}) {
  const queries: URLSearchParams[] = [];
  const app = await renderApp({
    route: BUDGETS_SETTINGS_PAGE_PATH,
    mock: { organizationAccount: organizationAccount('admin'), ...mock },
    respond: (request: MockRequest) => {
      if (request.pathname === path && request.method === 'GET') queries.push(request.searchParams);
      return undefined;
    },
  });
  return { app, queries, last: () => queries.at(-1) };
}

function tab(name: string): HTMLElement {
  const found = named('[role="tab"]', name);
  if (found === null) throw new Error(`No tab named "${name}"`);
  return found;
}

function choose(trigger: string, item: string) {
  click(button(trigger));
  const entry = named('[role="menuitemradio"]', item);
  if (entry === null) throw new Error(`No menu item "${item}"`);
  click(entry);
}

function table(): HTMLElement {
  const found = document.querySelector<HTMLElement>('[aria-labelledby="usage-heading"] tbody');
  if (found === null) throw new Error('Missing usage table');
  return found;
}

function exportHref(): string {
  const link = document.querySelector<HTMLAnchorElement>(`a[href^="${path}/export"]`);
  if (link === null) throw new Error('Missing export link');
  return link.getAttribute('href') ?? '';
}

describe('organization usage report', () => {
  it('switches grouping, keeps project and member tabs on one request and exports the grouping', async () => {
    // The plan meters are drawn against the fixtures' clock, still advancing for waitFor.
    const offset = Date.parse(FIXTURE_NOW) - Date.now();
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    const { queries, last } = await renderUsage();
    await waitFor(() => hasText('Checkout service'));
    expect(tab('Projects').getAttribute('aria-selected')).toBe('true');
    expect(last()?.has('groupBy')).toBe(false);
    expect(hasText('Export all scopes as CSV')).toBe(true);

    click(tab('Members'));
    await waitFor(() => hasText('alex@example.com'));
    expect(queries).toHaveLength(1);

    click(tab('Models'));
    await waitFor(() => hasText('claude-opus-4-5'));
    expect(last()?.get('groupBy')).toBe('model');
    expect(hasText('Unknown model')).toBe(true);
    expect(exportHref()).toContain('groupBy=model');
    expect(hasText('Export as CSV')).toBe(true);

    click(tab('Accounts'));
    await waitFor(() => hasText('Team Max'));
    expect(last()?.get('groupBy')).toBe('account');
    const plan = named('[role="group"]', 'Team Max plan limits');
    expect(plan?.textContent).toContain('Max 20x plan limits');
    expect(plan?.textContent).toContain('46% used');
    expect(named('[role="group"]', 'Team API key plan limits')).toBeNull();
    expect(hasText('No agent account')).toBe(true);
  });

  it('applies and clears filters in the query, the export and the rows', async () => {
    const { last } = await renderUsage();
    await waitFor(() => hasText('Checkout service'));
    const [checkout, docs] = usageProjects;

    choose('Project: All projects', docs.label);
    await waitFor(() => last()?.get('projectId') === docs.id);
    await waitFor(() => !hasText(checkout.label, table()));
    expect(exportHref()).toContain(`projectId=${docs.id}`);
    expect(button(`Project: ${docs.label}`).getAttribute('aria-haspopup')).toBe('menu');

    click(tab('Models'));
    choose('Agent account: All accounts', 'No agent account');
    await waitFor(() => last()?.get('accountId') === 'none');
    expect(last()?.get('projectId')).toBe(docs.id);
    choose('Model: All models', 'claude-sonnet-4-5');
    await waitFor(() => hasText('No usage matches these filters'));
    expect(last()?.get('model')).toBe('claude-sonnet-4-5');

    click(button('Clear filters'));
    await waitFor(() => hasText('gpt-5-codex'));
    for (const key of ['projectId', 'memberId', 'model', 'accountId'])
      expect(last()?.has(key)).toBe(false);
  });

  it('shows the loading state, not the previous rows, until the new grouping or period arrives', async () => {
    let release = () => {};
    const held = new Promise<undefined>((resolve) => {
      release = () => {
        resolve(undefined);
      };
    });
    await renderApp({
      route: BUDGETS_SETTINGS_PAGE_PATH,
      mock: { organizationAccount: organizationAccount('admin') },
      respond: ({ pathname, searchParams }) =>
        pathname === path && searchParams.get('period') === 'day' ? held : undefined,
    });
    await waitFor(() => hasText('Checkout service', table()));

    choose('Monthly', 'Daily totals');
    await waitFor(() => named('[role="status"]', 'Loading usage') !== null);
    // The monthly totals are not drawn as usage on the first day of the month.
    expect(document.querySelector('[aria-labelledby="usage-heading"] tbody')).toBeNull();
    expect(hasText('Day')).toBe(false);

    release();
    await waitFor(() => named('[role="status"]', 'Loading usage') === null);
    expect(hasText('Checkout service', table())).toBe(true);
    expect(hasText('Day')).toBe(true);
  });

  it('moves between months and day rows, and shows the empty month', async () => {
    const { last } = await renderUsage();
    await waitFor(() => hasText('Checkout service'));
    const month = initialUsageState().month;
    expect(button('Next month').disabled).toBe(true);

    choose('Monthly', 'Daily totals');
    await waitFor(() => last()?.get('period') === 'day');
    await waitFor(() => hasText('Day'));

    click(button('Previous month'));
    await waitFor(() => hasText('No usage in'));
    expect(last()?.get('month')).toBe(shiftMonth(month, -1));
    expect(button('Next month').disabled).toBe(false);
  });

  it('shows the error with a retry, then the report', async () => {
    let fail = true;
    const app = await renderApp({
      route: BUDGETS_SETTINGS_PAGE_PATH,
      mock: { organizationAccount: organizationAccount('admin') },
      respond: ({ pathname }) =>
        pathname === path && fail
          ? error(503, 'Service Unavailable', 'Usage is unavailable')
          : undefined,
    });
    await waitFor(() => hasText('Could not load usage'));
    expect(hasText('Usage is unavailable')).toBe(true);
    fail = false;
    click(button('Retry'));
    await waitFor(() => hasText('Checkout service'));
    expect(app.requests.filter((request) => request.path === path).length).toBeGreaterThan(1);
  });

  it('builds the default query without a grouping so older servers accept it', () => {
    const state = initialUsageState(Date.UTC(2026, 11, 11));
    expect(usageSearchFor(state)).toBe('month=2026-12&period=month');
    expect(usageSearchFor({ ...state, tab: 'member' })).toBe('month=2026-12&period=month');
    expect(usageSearchFor({ ...state, tab: 'account', filters: { memberId: team.id } })).toBe(
      `month=2026-12&period=month&groupBy=account&memberId=${team.id}`,
    );
  });
});
