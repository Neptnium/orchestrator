// @vitest-environment jsdom
import { MEMORY_ROUTE, MEMORY_SETTINGS_PAGE_PATH } from '@app/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasText,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type RenderAppOptions,
  type RenderedApp,
} from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import type { MockRequest } from '../../../test/fixtures/v2/contracts.ts';
import { memoryEntries, MEMORY_OTHER_PROJECT } from '../../../test/fixtures/v2/memory/data.ts';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { project, projectRecord } from '../../../test/fixtures/v2/shared/project';

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const owner = {
  organizationAccount: organizationAccount('owner'),
  sampleProject: { ...projectRecord(), organizationId: team.id },
};

/**
 * Opens the Memory page and waits for its list.
 *
 * @param options - Other `renderApp` options.
 * @returns The app.
 */
async function openPage(
  options: Partial<RenderAppOptions> = {},
): Promise<RenderedApp & { lists: string[] }> {
  const lists: string[] = [];
  const app = await renderApp({
    route: MEMORY_SETTINGS_PAGE_PATH,
    ...options,
    mock: { ...owner, ...options.mock },
    respond: (request: MockRequest) => {
      if (request.method === 'GET' && request.pathname === MEMORY_ROUTE) {
        lists.push(request.searchParams.toString());
      }
      return options.respond?.(request);
    },
  });
  await waitFor(() => document.querySelector('[aria-label="Loading memory"]') === null);
  return { ...app, lists };
}

/**
 * The listed entries' texts.
 *
 * @returns One text per row.
 */
function listed(): string[] {
  return Array.from(
    document.querySelectorAll('ul[aria-label="Memory entries"] > li p:first-of-type'),
  ).map((paragraph) => paragraph.textContent.trim());
}

/**
 * The row of the entry whose text contains `text`.
 *
 * @param text - Part of the text.
 * @returns The row.
 */
function row(text: string): HTMLElement {
  const item = Array.from(
    document.querySelectorAll<HTMLElement>('ul[aria-label="Memory entries"] > li'),
  ).find((candidate) => candidate.textContent.includes(text));
  if (item === undefined) throw new Error(`No row with ${text}`);
  return item;
}

/**
 * The button named `name` inside `root`.
 *
 * @param root - Container.
 * @param name - Visible text or aria-label.
 * @returns The button.
 */
function buttonIn(root: ParentNode, name: string): HTMLButtonElement {
  const found = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
    (candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent.trim()) === name,
  );
  if (found === undefined) throw new Error(`No button ${name}`);
  return found;
}

describe('Memory page', () => {
  it('lists every project’s entries, pinned first, with the proposals count and the policy', async () => {
    await openPage();
    expect(hasText('Memory')).toBe(true);
    expect(hasText('1 proposal to review.')).toBe(true);
    expect(listed()).toEqual(memoryEntries.map((entry) => entry.text));
    expect(row('pnpm test:integration').textContent).toContain('Pinned');
    expect(row('Redis integration').textContent).toContain('Agent in Fix flaky Redis tests');
    expect(row('Postgres stays').textContent).toContain(MEMORY_OTHER_PROJECT.name);
    expect(hasText('Organization policy')).toBe(true);
    expect(hasText('Agent memory in projects')).toBe(true);
  });

  it('hides the policy from a member and refuses a viewer', async () => {
    await openPage({ mock: { organizationAccount: organizationAccount('member') } });
    expect(hasText('Organization policy')).toBe(false);
    expect(listed().length).toBe(memoryEntries.length);
    cleanup();
    await renderApp({
      route: MEMORY_SETTINGS_PAGE_PATH,
      mock: { ...owner, organizationAccount: organizationAccount('viewer') },
    });
    await settle();
    expect(hasText('Project member access is required.')).toBe(true);
    expect(document.querySelector('ul[aria-label="Memory entries"]')).toBeNull();
  });

  it('filters to the proposals and accepts one', async () => {
    const app = await openPage();
    await act(async () => {
      click(buttonIn(document, 'Review proposals'));
      await settle();
    });
    expect(app.lists.at(-1)).toBe('status=proposed');
    expect(listed()).toEqual([memoryEntries[1]!.text]);
    await act(async () => {
      click(buttonIn(row('Redis integration'), 'Accept'));
      await settle();
    });
    const patch = app.requests.find((request) => request.method === 'PATCH');
    expect(patch?.path).toBe(`/api/projects/${project.id}/memory/${memoryEntries[1]!.id}`);
    expect(patch?.body).toEqual({ status: 'active' });
    await waitFor(() => hasText('No proposals to review.'));
  });

  it('asks before rejecting a proposal, and Cancel keeps it', async () => {
    const app = await openPage();
    await act(async () => {
      click(buttonIn(row('Redis integration'), 'Reject'));
      await settle();
    });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain('Reject this proposal?');
    await act(async () => {
      click(buttonIn(dialog!, 'Cancel'));
      await settle();
    });
    expect(app.requests.some((request) => request.method === 'DELETE')).toBe(false);
    await act(async () => {
      click(buttonIn(row('Redis integration'), 'Reject'));
      await settle();
    });
    await act(async () => {
      click(buttonIn(document.querySelector('[role="dialog"]')!, 'Reject'));
      await settle();
    });
    expect(app.requests.find((request) => request.method === 'DELETE')?.path).toBe(
      `/api/projects/${project.id}/memory/${memoryEntries[1]!.id}`,
    );
    await waitFor(() => !listed().includes(memoryEntries[1]!.text));
  });

  it('pins, archives and edits an entry', async () => {
    const app = await openPage();
    await act(async () => {
      click(buttonIn(row('Conventional Commits'), 'Pin'));
      await settle();
    });
    await act(async () => {
      click(buttonIn(row('staging deploy'), 'Restore'));
      await settle();
    });
    await act(async () => {
      click(buttonIn(row('Conventional Commits'), 'Edit'));
      await settle();
    });
    const textarea = row('Conventional Commits').querySelector('textarea')!;
    await act(async () => {
      typeInto(textarea, 'Use Conventional Commits.');
      await settle();
    });
    await act(async () => {
      click(buttonIn(row('Use Conventional Commits.'), 'Save'));
      await settle();
    });
    expect(
      app.requests.filter((request) => request.method === 'PATCH').map((request) => request.body),
    ).toEqual([
      { pinned: true },
      { status: 'active' },
      { text: 'Use Conventional Commits.', kind: 'convention' },
    ]);
  });

  it('shows the empty and error states', async () => {
    await openPage({ mock: { memoryEntries: [] } });
    expect(hasText('No memory yet.')).toBe(true);
    expect(hasText('No proposals to review.')).toBe(true);
    cleanup();
    await openPage({ mock: { memoryState: 'error' } });
    await waitFor(() => hasText('Service temporarily unavailable'));
    expect(document.querySelector('ul[aria-label="Memory entries"]')).toBeNull();
  });
});

describe('project settings Memory tab', () => {
  it('sets the mode, adds an entry and lists only this project’s entries', async () => {
    const app = await renderApp({ route: `/?settings=${project.id}&settingsTab=memory` });
    await waitFor(() => document.querySelector('ul[aria-label="Memory entries"]'));
    expect(listed()).not.toContain(memoryEntries[3]!.text);
    expect(listed()).toContain(memoryEntries[0]!.text);
    const automatic = await waitFor(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="radio"]')).find(
        (option) => option.textContent.trim() === 'Automatic',
      ),
    );
    await act(async () => {
      click(automatic);
      await settle();
    });
    expect(app.requests.find((request) => request.method === 'PUT')?.body).toEqual({
      mode: 'auto',
    });
    await waitFor(() => hasText('Agents get active entries; what they add is active at once.'));
    const textarea = document.querySelector<HTMLTextAreaElement>(
      'form[aria-label="Add an entry"] textarea',
    )!;
    await act(async () => {
      typeInto(textarea, 'Use the fake driver in tests.');
      await settle();
    });
    await act(async () => {
      click(buttonIn(document.querySelector('form[aria-label="Add an entry"]')!, 'Add entry'));
      await settle();
    });
    expect(app.requests.find((request) => request.method === 'POST')?.body).toEqual({
      text: 'Use the fake driver in tests.',
      kind: 'convention',
    });
    await waitFor(() => listed().includes('Use the fake driver in tests.'));
  });
});

describe('project settings Memory tab for a member', () => {
  it('lets a member add and review entries without the admin-only mode control', async () => {
    await renderApp({
      route: `/?settings=${project.id}&settingsTab=memory`,
      mock: { ...owner, organizationAccount: organizationAccount('member') },
    });
    await waitFor(() => document.querySelector('ul[aria-label="Memory entries"]'));
    expect(document.querySelector('form[aria-label="Add an entry"]')).not.toBeNull();
    expect(buttonIn(row('Redis integration'), 'Accept')).toBeTruthy();
    expect(document.querySelector('[role="tablist"][aria-label="Agent memory"]')).toBeNull();
    expect(hasText('Review')).toBe(true);
  });
});
