// @vitest-environment jsdom
import { CONTEXT_SETTINGS_PAGE_PATH, MAX_ALWAYS_INCLUDE_BYTES } from '@app/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  field,
  hasText,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type RenderAppOptions,
  type RenderedApp,
} from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import { contextDocuments } from '../../../test/fixtures/v2/context/data.ts';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { json } from '../../../test/fixtures/v2/responses.ts';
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

async function openPage(options: Partial<RenderAppOptions> = {}): Promise<RenderedApp> {
  const app = await renderApp({
    route: CONTEXT_SETTINGS_PAGE_PATH,
    ...options,
    mock: { ...owner, ...options.mock },
  });
  await waitFor(() => document.querySelector('[aria-label="Loading documents"]') === null);
  return app;
}

function buttonIn(root: ParentNode, name: string): HTMLButtonElement {
  const found = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
    (candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent.trim()) === name,
  );
  if (found === undefined) throw new Error(`No button ${name}`);
  return found;
}

async function press(root: ParentNode, name: string) {
  await act(async () => {
    click(buttonIn(root, name));
    await settle();
  });
}

async function openDocument(title: string) {
  await press(document, title);
  await waitFor(() => document.querySelector('[aria-label="Loading the document"]') === null);
}

describe('Context page', () => {
  it('lists the documents with their scope, size, usage and editor', async () => {
    await openPage();
    const rows = Array.from(
      document.querySelectorAll<HTMLElement>('ul[aria-label="Context documents"] > li'),
    ).map((row) => row.textContent);
    expect(rows).toHaveLength(contextDocuments.length);
    expect(rows[0]).toContain('Always included');
    expect(rows[0]).toContain(`${project.name} ·`);
    expect(rows[0]).toContain('12 reads this week');
    expect(rows[1]).toContain('All projects');
    expect(rows[2]).toContain('1 more you cannot see');
    expect(rows[2]).toContain('0 reads this week');
    expect(hasText('New document')).toBe(true);
  });

  it('edits a document from the version it was opened at, with a preview', async () => {
    const app = await openPage();
    await openDocument('Architecture overview');
    await act(async () => {
      typeInto(field<HTMLInputElement>('Title')!, 'Architecture');
      await settle();
    });
    await press(document, 'Preview');
    expect(document.querySelector('form h1, form h2')?.textContent).toBe('Architecture overview');
    await press(document, 'Save');
    const put = app.requests.find((request) => request.method === 'PUT');
    expect(put?.body).toMatchObject({
      expectedVersion: 7,
      document: { title: 'Architecture', tags: ['architecture'], scope: { kind: 'all' } },
    });
    await waitFor(() => hasText('Version 8 (current)'));
  });

  it('shows a conflict with a reload when the document changed meanwhile', async () => {
    await openPage({
      respond: (request) =>
        request.method === 'PUT'
          ? json(409, {
              statusCode: 409,
              error: 'Conflict',
              message: 'The document changed since you opened it (now version 8). Reload it.',
              code: 'context_version_conflict',
            })
          : undefined,
    });
    await openDocument('Architecture overview');
    await press(document, 'Save');
    expect(hasText('The document changed since you opened it (now version 8). Reload it.')).toBe(
      true,
    );
    expect(buttonIn(document, 'Reload')).toBeTruthy();
  });

  it('creates a scoped document and refuses an oversized always-included one', async () => {
    const app = await openPage();
    await press(document, 'New document');
    await act(async () => {
      typeInto(field<HTMLInputElement>('Title')!, 'Deploy notes');
      typeInto(field<HTMLInputElement>('Tags')!, 'ops, deploy');
      await settle();
    });
    await press(document, 'Selected projects');
    await act(async () => {
      click(document.querySelector<HTMLInputElement>('fieldset input[type="checkbox"]')!);
      await settle();
    });
    const markdown = document.querySelector<HTMLTextAreaElement>('form textarea')!;
    await act(async () => {
      typeInto(markdown, 'x'.repeat(MAX_ALWAYS_INCLUDE_BYTES + 1));
      await settle();
    });
    await act(async () => {
      click(document.querySelector<HTMLElement>('[role="switch"]')!);
      await settle();
    });
    await press(document, 'Create document');
    expect(hasText('Only documents up to 4 KB can be always included')).toBe(true);
    expect(app.requests.some((request) => request.method === 'POST')).toBe(false);
    await act(async () => {
      typeInto(markdown, '# Deploy\n\nUse the blue button.');
      await settle();
    });
    await press(document, 'Create document');
    expect(app.requests.find((request) => request.method === 'POST')?.body).toEqual({
      title: 'Deploy notes',
      body: '# Deploy\n\nUse the blue button.',
      tags: ['ops', 'deploy'],
      scope: { kind: 'projects', projectIds: [project.id] },
      alwaysInclude: true,
    });
  });

  it('restores an earlier version after confirmation', async () => {
    const app = await openPage();
    await openDocument('Release runbook');
    await waitFor(() => document.querySelector('ol[aria-label="Versions"]'));
    const first = Array.from(
      document.querySelectorAll<HTMLElement>('ol[aria-label="Versions"] > li'),
    ).find((row) => row.textContent.includes('Version 1'))!;
    await press(first, 'Restore');
    await press(document.querySelector('[role="dialog"]')!, 'Restore');
    expect(app.requests.find((request) => request.path.endsWith('/restore'))?.body).toEqual({
      version: 1,
      expectedVersion: 4,
    });
  });

  it('gives members a read-only view and viewers nothing', async () => {
    await openPage({ mock: { organizationAccount: organizationAccount('member') } });
    expect(hasText('New document')).toBe(false);
    await openDocument('Architecture overview');
    expect(document.querySelector('form')).toBeNull();
    expect(document.querySelector('h3')?.textContent).toBe('Architecture overview');
    expect(hasText('The server is a NestJS app over')).toBe(true);
    await waitFor(() => document.querySelector('ol[aria-label="Versions"]'));
    expect(
      Array.from(document.querySelectorAll('button')).some(
        (b) => b.textContent.trim() === 'Restore',
      ),
    ).toBe(false);
    cleanup();
    await renderApp({
      route: CONTEXT_SETTINGS_PAGE_PATH,
      mock: { ...owner, organizationAccount: organizationAccount('viewer') },
    });
    await settle();
    expect(hasText('Organization member access is required.')).toBe(true);
  });

  it('shows the empty and error states', async () => {
    await openPage({ mock: { contextDocuments: [] } });
    expect(hasText('No documents yet.')).toBe(true);
    cleanup();
    await openPage({ mock: { contextState: 'error' } });
    await waitFor(() => hasText('Service temporarily unavailable'));
  });
});

describe('review round 1', () => {
  it('saves against the version the draft was opened at, even after a refetch', async () => {
    const original = contextDocuments[1]!;
    let reads = 0;
    const app = await openPage({
      respond: (request) => {
        if (request.method !== 'GET' || !request.pathname.endsWith(`/context/${original.id}`)) {
          return undefined;
        }
        reads++;
        return json(200, reads === 1 ? original : { ...original, version: 8 });
      },
    });
    await openDocument('Architecture overview');
    await act(async () => {
      typeInto(field<HTMLInputElement>('Title')!, 'Architecture (draft)');
      await settle();
    });
    await act(async () => {
      window.dispatchEvent(new Event('visibilitychange'));
      await settle();
    });
    await waitFor(() => reads >= 2);
    await press(document, 'Save');
    expect(app.requests.find((request) => request.method === 'PUT')?.body).toMatchObject({
      expectedVersion: 7,
      document: { title: 'Architecture (draft)' },
    });
  });
});

describe('review round 2', () => {
  it('locks the editor while a save is pending, so no later edit is lost', async () => {
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await openPage({
      respond: async (request) => {
        if (request.method === 'PUT') await pending;
        return undefined;
      },
    });
    await openDocument('Architecture overview');
    await act(async () => {
      typeInto(field<HTMLInputElement>('Title')!, 'Architecture v2');
      await settle();
    });
    await act(async () => {
      click(buttonIn(document, 'Save'));
      await settle();
    });
    const form = document.querySelector('form')!;
    const editable = Array.from(
      form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement>(
        'input, textarea, [role="switch"], [role="tab"], [role="radio"]',
      ),
    );
    expect(editable.length).toBeGreaterThan(3);
    expect(editable.filter((element) => !element.matches(':disabled'))).toEqual([]);
    await act(async () => {
      release?.();
      await settle();
    });
    await waitFor(() => !field<HTMLInputElement>('Title')!.matches(':disabled'));
    expect(field<HTMLInputElement>('Title')!.value).toBe('Architecture v2');
  });
});
