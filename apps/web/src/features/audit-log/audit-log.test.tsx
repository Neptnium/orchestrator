// @vitest-environment jsdom
import {
  AUDIT_EVENTS_PATH,
  AUDIT_LOG_SETTINGS_PAGE_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
} from '@app/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  field,
  hasText,
  named,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type RenderAppOptions,
  type RenderedApp,
} from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import {
  AUDIT_PROJECT_ID,
  AUDIT_SANDBOX_ID,
  AUDIT_USER_AGENT,
  auditEvent,
  auditEvents,
} from '../../../test/fixtures/v2/audit-log/data.ts';
import { account } from '../../../test/fixtures/v2/auth/account.ts';
import type { MockRequest } from '../../../test/fixtures/v2/contracts.ts';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { json } from '../../../test/fixtures/v2/responses.ts';
import { AUDIT_ADMIN_REQUIRED_TEXT, AUDIT_MISSING_TEXT, auditExportUrl } from './api';
import { auditFilterOf, validateAuditLogSearch } from './search';

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const PAGE = AUDIT_LOG_SETTINGS_PAGE_PATH;

/** Every list request the page sent, with its query. */
type ListRequests = URLSearchParams[];

/**
 * Opens the page, recording each list request, and waits until it left its
 * loading state.
 *
 * @param options - Other `renderApp` options.
 * @returns The app and the list requests.
 */
async function openPage(
  options: Partial<RenderAppOptions> = {},
): Promise<{ app: RenderedApp; lists: ListRequests }> {
  const lists: ListRequests = [];
  const app = await renderApp({
    route: PAGE,
    ...options,
    respond: (request: MockRequest) => {
      if (request.pathname === AUDIT_EVENTS_PATH) lists.push(request.searchParams);
      return options.respond?.(request);
    },
  });
  await waitFor(() => document.querySelector('[aria-label="Loading the audit log"]') === null);
  return { app, lists };
}

/**
 * The table's rows, as the text of their cells.
 *
 * @returns One array of cell texts per row.
 */
function rows(): string[][] {
  return Array.from(document.querySelectorAll('tbody tr')).map((row) =>
    Array.from(row.querySelectorAll('td')).map((cell) => cell.textContent.trim()),
  );
}

/**
 * Chooses an option of a labelled select.
 *
 * @param label - The select's label.
 * @param value - The option's value.
 */
function choose(label: string, value: string): void {
  const select = field(label) as unknown as HTMLSelectElement | null;
  if (select === null) throw new Error(`No select ${label}`);
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called below with the element as `this`.
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

/**
 * A button by its accessible name.
 *
 * @param name - The name.
 * @returns The button.
 */
function buttonNamed(name: string): HTMLButtonElement {
  const found = named<HTMLButtonElement>('button', name);
  if (found === null) throw new Error(`No button ${name}`);
  return found;
}

describe('opening the audit log', () => {
  it('is an Admin page, beside source control', async () => {
    const app = await renderApp({ route: SOURCE_CONTROL_SETTINGS_PAGE_PATH });
    expect(named('nav[aria-label="Main"] a', 'Source control')).not.toBeNull();
    const link = named<HTMLAnchorElement>('nav[aria-label="Main"] a', 'Audit log');
    expect(link).not.toBeNull();
    if (link === null) return;
    click(link);
    await waitFor(() => app.router.state.location.pathname === PAGE);
    await waitFor(() => named('h2', 'Audit log') !== null);
    expect(document.querySelector('h1')?.textContent).toBe('AdminAudit log');
    expect(named('nav[aria-label="Main"] a', 'Audit log')?.getAttribute('aria-current')).toBe(
      'page',
    );
  });

  it('keeps every section reachable on a phone', async () => {
    await openPage({ mobile: true });
    click(named<HTMLButtonElement>('button', 'Open navigation')!);
    const drawer = await waitFor(() =>
      document.querySelector('[role="dialog"][aria-label="Navigation"]'),
    );
    const admin = named<HTMLButtonElement>('nav[aria-label="Main"] h2 button', 'Admin');
    const links = Array.from(
      document
        .getElementById(admin?.getAttribute('aria-controls') ?? '')
        ?.querySelectorAll<HTMLAnchorElement>('a') ?? [],
    ).map((link) => link.textContent.trim());
    // Every instance page is listed (a page added later joins them), once each.
    expect(links).toEqual(
      expect.arrayContaining([
        'Sandboxes',
        'Audit log',
        'Source control',
        'Single sign-on',
        'Policy defaults',
        'Model routing',
      ]),
    );
    expect(new Set(links).size).toBe(links.length);
    // Personal sections stay one tap away, in the settings the gear opens.
    expect(drawer.contains(named('nav[aria-label="Main"] button', 'Settings'))).toBe(true);
  });
});

describe('the table', () => {
  it('lists the events newest first: time, actor, action with its details, target, outcome, source', async () => {
    await openPage();
    const table = rows();
    expect(table).toHaveLength(auditEvents.length);
    expect(table[0]?.slice(1)).toEqual([
      account.email,
      'Variable setDetailsname: GZCTF_TOKEN · created: true',
      `Project ${AUDIT_PROJECT_ID.slice(0, 8)}…`,
      'Succeeded',
      `203.0.113.7${AUDIT_USER_AGENT}`,
    ]);
    expect(table[1]?.[1]).toBe(`Runner of sandbox ${AUDIT_SANDBOX_ID.slice(0, 8)}…`);
    expect(table[3]?.slice(1, 5)).toEqual([
      'Anonymous',
      'Runner token refusedDetailsscope: events · code: unauthorized · reason: unknown_token',
      'Sandbox',
      'Denied',
    ]);
    expect(table[4]?.[4]).toBe('Failed');
    expect(table[5]?.[1]).toBe('System');
    expect(table[5]?.[5]).toBe('—');
    // The time is the event's, in full in its machine-readable form.
    expect(document.querySelector('tbody time')?.getAttribute('dateTime')).toBe(
      auditEvents[0]?.occurredAt,
    );
  });

  it('opens the full audit reason on demand', async () => {
    await openPage();
    const details = document
      .querySelectorAll<HTMLDetailsElement>('tbody tr')[3]
      ?.querySelector('details');
    const summary = details?.querySelector('summary');
    expect(details?.open).toBe(false);
    expect(summary).toBeDefined();
    summary?.click();
    expect(details?.open).toBe(true);
    expect(details?.textContent).toContain('reason: unknown_token');
  });

  it("shows a newer server's action by its code", async () => {
    await openPage({
      mock: {
        auditEvents: [
          auditEvent(1, {
            action: 'future_policy.create',
            target: { kind: 'future_policy', id: 'policy-1' },
          }),
        ],
      },
    });
    expect(rows()[0]?.slice(2, 4)).toEqual(['future_policy.create', 'future_policy policy-1']);
  });

  it('loads older events page by page', async () => {
    const many = Array.from({ length: 60 }, (_, index) =>
      auditEvent(200 - index, { metadata: { index } }),
    );
    const { lists } = await openPage({ mock: { auditEvents: many } });
    expect(rows()).toHaveLength(50);
    click(buttonNamed('Load older events'));
    await waitFor(() => rows().length === 60);
    expect(lists.at(-1)?.get('cursor')).toBe(many[49]?.id);
    expect(named('button', 'Load older events')).toBeNull();
  });

  it('says when nothing matches', async () => {
    await openPage({ mock: { auditEvents: [] } });
    expect(hasText('No event yet.')).toBe(true);
    choose('Outcome', 'denied');
    await waitFor(() => hasText('No event matches these filters.'));
  });
});

describe('filters', () => {
  it('filters by action, outcome and actor kind, in the URL and the request', async () => {
    const { app, lists } = await openPage();
    choose('Action', 'runner.token_refused');
    await waitFor(() => rows().length === 1);
    expect(lists.at(-1)?.get('action')).toBe('runner.token_refused');
    choose('Outcome', 'denied');
    choose('Actor', 'anonymous');
    await waitFor(() => lists.at(-1)?.get('actorKind') === 'anonymous');
    expect(lists.at(-1)?.get('outcome')).toBe('denied');
    expect(app.router.state.location.search).toMatchObject({
      action: 'runner.token_refused',
      outcome: 'denied',
      actorKind: 'anonymous',
    });
    await waitFor(() => rows().length === 1);

    click(buttonNamed('Clear filters'));
    await waitFor(() => rows().length === auditEvents.length);
    expect(named('button', 'Clear filters')).toBeNull();
  });

  it('turns days into the instants they start and end at, the last day included', async () => {
    const { lists } = await openPage();
    const from = field<HTMLInputElement>('From');
    const to = field<HTMLInputElement>('To');
    if (from === null || to === null) throw new Error('No date fields');
    typeInto(from, '2026-12-10');
    typeInto(to, '2026-12-10');
    await waitFor(() => lists.at(-1)?.get('to') !== null);
    expect(lists.at(-1)?.get('from')).toBe(new Date(2026, 11, 10).toISOString());
    expect(lists.at(-1)?.get('to')).toBe(new Date(2026, 11, 11).toISOString());

    // A reversed range: said under the field, and its end is not sent.
    typeInto(to, '2026-12-01');
    await waitFor(() => hasText('Pick a day on or after the first one'));
    await waitFor(() => lists.at(-1)?.get('to') === null);
    // Nothing can be downloaded while the form shows a range it does not apply.
    expect(named('a', 'CSV')).toBeNull();
    expect(named('a', 'JSON lines')).toBeNull();
    expect(named('[aria-disabled="true"]', 'CSV')).not.toBeNull();
  });

  it('keeps only the events of an actor or a target picked in the table', async () => {
    const { lists } = await openPage();
    click(buttonNamed(`Show only the events of ${account.email}`));
    await waitFor(() => lists.at(-1)?.get('actorId') === account.id);
    await settle();
    expect(rows().every((row) => row[1] === account.email)).toBe(true);
    click(buttonNamed(`Show only the events of Project ${AUDIT_PROJECT_ID}`));
    await waitFor(() => lists.at(-1)?.get('targetId') === AUDIT_PROJECT_ID);
    expect(lists.at(-1)?.get('targetKind')).toBe('project');
    await settle();
    expect(rows()).toHaveLength(2);

    click(buttonNamed(`Remove the filter Actor ${account.id.slice(0, 8)}…`));
    await waitFor(() => lists.at(-1)?.get('actorId') === null);
    expect(lists.at(-1)?.get('targetId')).toBe(AUDIT_PROJECT_ID);
  });

  it('reads the URL leniently', () => {
    expect(
      validateAuditLogSearch({
        from: '2026-02-30',
        to: '2026-12-01',
        action: 'auth.unknown',
        outcome: 'denied',
        actorId: 'not-an-id',
        targetId: 'x',
      }),
    ).toEqual({
      from: undefined,
      to: '2026-12-01',
      action: undefined,
      outcome: 'denied',
      actorKind: undefined,
      actorId: undefined,
      targetKind: undefined,
      targetId: undefined,
    });
  });
});

describe('export', () => {
  it('links the CSV and JSON lines exports of what the filters select', async () => {
    await openPage();
    choose('Action', 'auth.login');
    await settle();
    const csv = named<HTMLAnchorElement>('a', 'CSV');
    const jsonl = named<HTMLAnchorElement>('a', 'JSON lines');
    const filter = auditFilterOf({ ...validateAuditLogSearch({}), action: 'auth.login' });
    expect(csv?.getAttribute('href')).toBe(auditExportUrl(filter, 'csv'));
    expect(jsonl?.getAttribute('href')).toBe(auditExportUrl(filter, 'jsonl'));
    expect(csv?.getAttribute('href')).toBe('/api/audit/events/export?action=auth.login&format=csv');
    expect(csv?.hasAttribute('download')).toBe(true);
  });
});

describe('who may read it', () => {
  it('scopes an organization administrator’s list and downloads to the selected organization', async () => {
    const { lists } = await openPage({
      mock: {
        organizationAccount: organizationAccount('admin'),
        auditEvents: auditEvents.slice(0, 2).map((event, index) => ({
          ...event,
          organizationId: index === 0 ? team.id : '7c5dfb9f-eb19-43f3-a697-acb579800621',
        })),
      },
    });
    await waitFor(() => rows().length === 1);
    expect(lists.map((query) => query.get('organizationId'))).toEqual([team.id]);
    expect(named<HTMLAnchorElement>('a', 'CSV')?.getAttribute('href')).toContain(
      `organizationId=${team.id}`,
    );
    expect(named<HTMLAnchorElement>('a', 'JSON lines')?.getAttribute('href')).toContain(
      `organizationId=${team.id}`,
    );
    expect(hasText(`Showing events for ${team.name}`)).toBe(true);
  });

  it('keeps instance audit access global even with an organization selected', async () => {
    const { lists } = await openPage({
      mock: { organizationAccount: organizationAccount('viewer', true) },
    });
    await waitFor(() => rows().length === auditEvents.length);
    expect(lists[0]?.has('organizationId')).toBe(false);
    expect(named<HTMLAnchorElement>('a', 'CSV')?.getAttribute('href')).not.toContain(
      'organizationId',
    );
  });

  it('tells an account that is not an admin, without asking the server', async () => {
    const { lists } = await openPage({
      respond: (request) =>
        request.pathname === '/api/auth/me' ? json(200, { ...account, admin: false }) : undefined,
    });
    await waitFor(() => hasText(AUDIT_ADMIN_REQUIRED_TEXT));
    expect(lists).toEqual([]);
    expect(document.querySelector('table')).toBeNull();
  });

  it.each([
    ['forbidden', AUDIT_ADMIN_REQUIRED_TEXT],
    ['missing', AUDIT_MISSING_TEXT],
  ] as const)('explains a %s answer', async (state, text) => {
    await openPage({ mock: { auditLogState: state } });
    await waitFor(() => hasText(text));
    expect(named('a', 'CSV')).toBeNull();
  });

  it('offers to try again after an error', async () => {
    let fail = true;
    await openPage({
      respond: (request) =>
        request.pathname === AUDIT_EVENTS_PATH && fail
          ? json(500, { statusCode: 500, error: 'Error', message: 'Database unavailable' })
          : undefined,
    });
    await waitFor(() => hasText('Could not load the audit log: Database unavailable'));
    fail = false;
    click(buttonNamed('Try again'));
    await waitFor(() => rows().length === auditEvents.length);
  });
});
