// @vitest-environment jsdom
import { ADMIN_SANDBOXES_PATH, ADMIN_SANDBOXES_SETTINGS_PAGE_PATH } from '@app/protocol';
import { focusManager } from '@tanstack/react-query';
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
} from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import {
  adminSandboxList,
  adminSandboxRow,
  adminSandboxRows,
  otherOrganization,
} from '../../../test/fixtures/v2/admin-sandboxes/data.ts';
import { json } from '../../../test/fixtures/v2/responses.ts';
import type { MockRequest } from '../../../test/fixtures/v2/contracts.ts';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';
import { ADMIN_REQUIRED_TEXT } from './AdminSandboxesPage';
import { gigabytes, sandboxMode, uptime, usageView } from './format';

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

const NOW = Date.parse(adminSandboxRows[0]?.usage?.sampledAt ?? '') + 5000;

async function openPage(mock: RenderAppOptions['mock'] = {}) {
  const requests: MockRequest[] = [];
  const app = await renderApp({
    route: ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
    mock: { organizationAccount: organizationAccount('owner', true), ...mock },
    respond: (request: MockRequest) => {
      if (request.pathname.startsWith('/api/admin/') || request.method === 'POST')
        requests.push(request);
      return undefined;
    },
  });
  await waitFor(() => !hasText('Loading sandboxes…'));
  return { app, requests };
}

function lists(requests: MockRequest[]): URLSearchParams[] {
  return requests
    .filter((request) => request.pathname === ADMIN_SANDBOXES_PATH)
    .map((request) => request.searchParams);
}

function buttonNamed(name: string): HTMLButtonElement {
  const found = named<HTMLButtonElement>('button', name);
  if (found === null) throw new Error(`No button ${name}`);
  return found;
}

function rowNames(): string[] {
  return Array.from(document.querySelectorAll('tbody tr td:nth-child(2) span[title]')).map(
    (cell) => cell.getAttribute('title') ?? '',
  );
}

describe('admin sandboxes page', () => {
  it('lists the running sandboxes of every organization for the instance admin', async () => {
    const { requests } = await openPage();
    expect(lists(requests)[0]?.get('state')).toBe('running');
    expect(lists(requests)[0]?.has('organizationId')).toBe(false);
    expect(rowNames()).toHaveLength(4);
    expect(rowNames()).toContain('receipts-rounding');
    expect(hasText('Organization')).toBe(true);
    expect(hasText(otherOrganization.name)).toBe(true);
    const tiles = document.querySelector('ul[aria-label="Sandbox counts"]')?.textContent ?? '';
    expect(tiles).toContain('Running4');
    expect(tiles).toContain('Paused1');
    expect(tiles).toContain('Docker · this host4');
    // A long title stays whole in its tooltip.
    expect(rowNames().some((name) => name.startsWith('Migrate the settlement backfill'))).toBe(
      true,
    );
    // Open egress and the autonomous mode stand out; a row without a sample says so.
    expect(hasText('Open')).toBe(true);
    // Mode, as the reference names it: from the approval mode and egress.
    const modes = Array.from(document.querySelectorAll('tbody tr')).map(
      (row) => row.querySelector('td[data-column="mode"]')?.textContent ?? '',
    );
    expect(modes).toEqual(['Locked-down', 'Autonomous', 'Standard', 'Standard']);
    expect(hasText('Approve for me')).toBe(false);
    expect(document.body.innerHTML).toContain('No live data.');
  });

  it('filters by state through the server', async () => {
    const { requests } = await openPage();
    click(buttonNamed('Paused 1'));
    await waitFor(() => lists(requests).some((search) => search.get('state') === 'paused'));
    await waitFor(() => rowNames().length === 1);
    expect(rowNames()).toEqual(['flaky-payout-test']);
  });

  it('shows an organization admin only their organization, without the organization column', async () => {
    await openPage({ organizationAccount: organizationAccount('admin', false) });
    expect(rowNames()).not.toContain('receipts-rounding');
    expect(rowNames()).toHaveLength(3);
    expect(named('th', 'Organization')).toBeNull();
  });

  it('tells a member the screen is for admins, without requesting the list', async () => {
    const { requests } = await openPage({
      organizationAccount: organizationAccount('member', false),
    });
    expect(hasText(ADMIN_REQUIRED_TEXT)).toBe(true);
    expect(lists(requests)).toHaveLength(0);
  });

  it('says when there is no sandbox and when the provider does not answer', async () => {
    await openPage({ adminSandboxRows: [] });
    expect(hasText('No running sandboxes')).toBe(true);
    cleanup();
    await openPage({ adminSandboxesUnreachable: true });
    expect(document.body.textContent).toContain('The Docker engine did not answer.');
  });

  it('expands a row into its isolation, Docker, egress and secrets cards', async () => {
    await openPage();
    click(buttonNamed('Show details of pay-482-idempotency'));
    await settle();
    expect(hasText('Isolation')).toBe(true);
    // The profile is the current policy's choice, not verified on the running sandbox.
    expect(hasText('Policy profile')).toBe(true);
    expect(document.body.textContent).toContain(
      'a running sandbox keeps the profile it started with',
    );
    expect(hasText('No Docker engine')).toBe(true);
    expect(hasText('Allowlist (3 hosts)')).toBe(true);
    expect(document.body.textContent).toContain('Injected: 2');
    expect(buttonNamed('Hide details of pay-482-idempotency').getAttribute('aria-expanded')).toBe(
      'true',
    );
  });

  it('suspends the selected sandboxes after a confirmation, one request per sandbox', async () => {
    const { requests } = await openPage();
    expect(buttonNamed('Suspend selected').disabled).toBe(true);
    const selectAll = document.querySelector<HTMLInputElement>(
      'input[aria-label="Select every sandbox"]',
    );
    if (selectAll === null) throw new Error('No select-all checkbox');
    click(selectAll);
    await settle();
    click(buttonNamed('Suspend selected'));
    await settle();
    expect(hasText('Suspend 4 sandboxes?')).toBe(true);
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(0);
    click(buttonNamed('Suspend sandboxes'));
    await waitFor(() => hasText('Suspend: suspension requested for 4 sandboxes.'));
    const posts = requests.filter((request) => request.method === 'POST');
    expect(posts.map((request) => request.pathname).sort()).toEqual(
      adminSandboxRows
        .filter((row) => row.status === 'running')
        .map(
          (row) =>
            `/api/organizations/${row.organization?.id ?? ''}/sandboxes/${row.sandboxId}/sleep`,
        )
        .sort(),
    );
  });

  it('reports the submitted rows even when a refresh changes the list mid-action', async () => {
    let posts = 0;
    let moved = false;
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await renderApp({
      route: ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
      mock: { organizationAccount: organizationAccount('owner', true) },
      respond: async (request: MockRequest) => {
        if (request.method === 'POST') {
          posts += 1;
          if (posts === 2) await held;
          return undefined;
        }
        if (moved && request.pathname === ADMIN_SANDBOXES_PATH) {
          // The first sandbox is suspending now: it left the Running list.
          const rows = adminSandboxRows.map((row, index) =>
            index === 0 ? { ...row, status: 'idle_stopping' as const } : row,
          );
          return json(200, adminSandboxList(rows, 'running'));
        }
        return undefined;
      },
    });
    await waitFor(() => !hasText('Loading sandboxes…'));
    const selectAll = document.querySelector<HTMLInputElement>(
      'input[aria-label="Select every sandbox"]',
    );
    if (selectAll === null) throw new Error('No select-all checkbox');
    click(selectAll);
    await settle();
    click(buttonNamed('Suspend selected'));
    await settle();
    click(buttonNamed('Suspend sandboxes'));
    await waitFor(() => posts === 2);
    moved = true;
    // The page comes back into focus: React Query refetches the stale list.
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    focusManager.setFocused(undefined);
    await waitFor(() => rowNames().length === 3);
    release?.();
    await waitFor(() => hasText('Suspend: suspension requested for 4 sandboxes.'));
  });

  it('resets one sandbox from its row, without typing when no unpushed work is reported', async () => {
    const { requests } = await openPage();
    click(buttonNamed('Show details of pay-482-idempotency'));
    await settle();
    click(buttonNamed('Reset pay-482-idempotency to a clean image'));
    await waitFor(() => hasText('No unpushed changes reported'));
    expect(hasText('Reset 1 sandbox?')).toBe(true);
    expect(document.body.textContent).toContain(
      'Uncommitted and unpushed work in the sandbox is lost',
    );
    expect(field('Type reset to confirm')).toBeNull();
    const checks = lists(requests).filter((search) => search.has('changesFor'));
    expect(checks.map((search) => search.get('changesFor'))).toEqual([
      adminSandboxRows[0]?.sandboxId,
    ]);
    click(buttonNamed('Reset sandbox'));
    await waitFor(() => hasText('Reset: reset to a clean image requested for 1 sandbox.'));
    const posts = requests.filter((request) => request.method === 'POST');
    expect(posts.map((request) => request.pathname)).toEqual([
      `/api/organizations/${adminSandboxRows[0]?.organization?.id ?? ''}/sandboxes/${adminSandboxRows[0]?.sandboxId ?? ''}/reset`,
    ]);
  });

  it('requires typing reset when a selected sandbox has unpushed changes', async () => {
    const { requests } = await openPage();
    const selectAll = document.querySelector<HTMLInputElement>(
      'input[aria-label="Select every sandbox"]',
    );
    if (selectAll === null) throw new Error('No select-all checkbox');
    click(selectAll);
    await settle();
    click(buttonNamed('Reset selected'));
    await waitFor(() => hasText('Unpushed changes'));
    const confirm = buttonNamed('Reset sandboxes');
    expect(confirm.disabled).toBe(true);
    const input = field('Type reset to confirm');
    if (input === null) throw new Error('No typed confirmation');
    typeInto(input, 'rese');
    await settle();
    expect(buttonNamed('Reset sandboxes').disabled).toBe(true);
    typeInto(input, 'reset');
    await settle();
    expect(buttonNamed('Reset sandboxes').disabled).toBe(false);
    click(buttonNamed('Reset sandboxes'));
    await waitFor(() => hasText('Reset: reset to a clean image requested for 4 sandboxes.'));
    expect(
      requests.filter(
        (request) => request.method === 'POST' && request.pathname.endsWith('/reset'),
      ),
    ).toHaveLength(4);
  });

  it('lists every session that loses its workspace, with private conversations masked', async () => {
    await openPage();
    const backfill = document.querySelector<HTMLInputElement>(
      'input[aria-label^="Select Migrate"]',
    );
    if (backfill === null) throw new Error('No backfill row');
    click(backfill);
    await settle();
    click(buttonNamed('Reset selected'));
    const list = await waitFor(() =>
      document.querySelector('ul[aria-label^="Sessions that lose the workspace of"]'),
    );
    expect(Array.from(list.querySelectorAll('li')).map((item) => item.textContent)).toEqual([
      `${adminSandboxRows[2]?.session?.title ?? ''} · Priya Raman`,
      'Private session · alex@example.com',
    ]);
  });

  it('requires typing reset when a sandbox has no Git checkout to tell unpushed work by', async () => {
    await renderApp({
      route: ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
      mock: { organizationAccount: organizationAccount('owner', true) },
      // The server leaves the flag out: a session without a repository.
      respond: (request: MockRequest) =>
        request.searchParams.has('changesFor')
          ? json(200, adminSandboxList(adminSandboxRows, 'all'))
          : undefined,
    });
    await waitFor(() => !hasText('Loading sandboxes…'));
    click(buttonNamed('Show details of pay-482-idempotency'));
    await settle();
    click(buttonNamed('Reset pay-482-idempotency to a clean image'));
    await waitFor(() => hasText('Changes unknown'));
    expect(field('Type reset to confirm')).not.toBeNull();
    expect(buttonNamed('Reset sandbox').disabled).toBe(true);
  });

  it('requires typing reset when the server cannot tell about unpushed work', async () => {
    await renderApp({
      route: ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
      mock: { organizationAccount: organizationAccount('owner', true) },
      respond: (request: MockRequest) =>
        request.searchParams.has('changesFor')
          ? json(500, { statusCode: 500, error: 'Internal Server Error', message: 'down' })
          : undefined,
    });
    await waitFor(() => !hasText('Loading sandboxes…'));
    click(buttonNamed('Show details of pay-482-idempotency'));
    await settle();
    click(buttonNamed('Reset pay-482-idempotency to a clean image'));
    await waitFor(() => hasText('Changes unknown'));
    expect(field('Type reset to confirm')).not.toBeNull();
    expect(buttonNamed('Reset sandbox').disabled).toBe(true);
  });

  it('checks unpushed work again each time the reset confirmation opens', async () => {
    let unpushed = false;
    await renderApp({
      route: ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
      mock: { organizationAccount: organizationAccount('owner', true) },
      respond: (request: MockRequest) => {
        if (!request.searchParams.has('changesFor')) return undefined;
        const rows = adminSandboxRows.map((row) => ({
          ...row,
          ...(row === adminSandboxRows[0] ? { unpushedChanges: unpushed } : {}),
        }));
        return json(200, adminSandboxList(rows, 'all'));
      },
    });
    await waitFor(() => !hasText('Loading sandboxes…'));
    click(buttonNamed('Show details of pay-482-idempotency'));
    await settle();
    click(buttonNamed('Reset pay-482-idempotency to a clean image'));
    await waitFor(() => hasText('No unpushed changes reported'));
    click(buttonNamed('Cancel'));
    await settle();
    // A turn reports new changes before the admin opens the reset again.
    unpushed = true;
    click(buttonNamed('Reset pay-482-idempotency to a clean image'));
    await waitFor(() => field('Type reset to confirm') !== null);
    expect(buttonNamed('Reset sandbox').disabled).toBe(true);
  });

  it('cancels a confirmation without acting', async () => {
    const { requests } = await openPage();
    const first = document.querySelector<HTMLInputElement>(
      'input[aria-label="Select pay-482-idempotency"]',
    );
    if (first === null) throw new Error('No row checkbox');
    click(first);
    await settle();
    click(buttonNamed('Stop selected'));
    await settle();
    click(buttonNamed('Cancel'));
    await settle();
    expect(hasText('Stop 1 sandbox?')).toBe(false);
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(0);
  });
});

describe('admin sandboxes formatting', () => {
  it('turns the usage bar amber from 80 % of a limit and marks old samples', () => {
    const busy = adminSandboxRows[2];
    if (busy === undefined) throw new Error('Missing sample');
    const view = usageView(busy, NOW);
    expect(view).toMatchObject({ text: '8 vCPU · 13/16 GB', high: true, stale: false });
    expect(usageView(busy, NOW + 60_000).stale).toBe(true);
    const calm = usageView(adminSandboxRow(9), NOW);
    expect(calm).toMatchObject({ text: '2 vCPU · 3.1/8 GB', high: false });
    expect(calm.ratio).toBeCloseTo(3.1 / 8, 2);
  });

  it('shows granted limits and no bar without a sample', () => {
    const view = usageView(adminSandboxRow(9, { usage: null }), NOW);
    expect(view).toMatchObject({ text: '2 vCPU · 8 GB', ratio: null });
    expect(view.detail).toContain('No live data');
  });

  it('names the mode from the approval mode and egress', () => {
    expect(sandboxMode('auto_approve', 'restricted')).toBe('autonomous');
    expect(sandboxMode('auto_approve', 'open')).toBe('autonomous');
    expect(sandboxMode('approve_for_me', 'restricted')).toBe('locked-down');
    expect(sandboxMode('approve_for_me', 'open')).toBe('standard');
    expect(sandboxMode('auto', 'restricted')).toBe('standard');
    expect(sandboxMode('auto', 'open')).toBe('standard');
  });

  it('formats sizes and uptimes', () => {
    expect(gigabytes(3.14 * 1024 ** 3)).toBe('3.1');
    expect(gigabytes(16 * 1024 ** 3)).toBe('16');
    expect(gigabytes(1024)).toBe('<0.1');
    const row = adminSandboxRow(9, { startedAt: new Date(NOW - 132 * 60_000).toISOString() });
    expect(uptime(row, NOW)).toBe('2h 12m');
    expect(uptime({ ...row, status: 'sleeping' }, NOW)).toBe('–');
  });
});
