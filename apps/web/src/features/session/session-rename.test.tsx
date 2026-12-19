// @vitest-environment jsdom
import { MAX_SESSION_TITLE_LENGTH, sessionDisplayTitle } from '@app/protocol';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { named, renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click, focused, press } from '../../../test/dom';
import { sessionDetail, workerBySlug, workers } from '../../../test/fixtures/v2';
import { error, json } from '../../../test/fixtures/v2/responses';
import { patchedSession } from '../../../test/fixtures/v2/session/mutations';
import { sharedSessionPath, sharedSessionStreams } from '../../../test/fixtures/v2/session/people';
import { fixtureSessionPath } from '../../../test/fixtures/v2/shared/sessions';
import { closeOverlay } from '../command-palette/overlay-state';

const worker = workerBySlug('santa-badge');
const route = fixtureSessionPath(worker.slug);
const original = sessionDisplayTitle(worker.summary);
const header = 'header button[aria-label^="Rename session:"]';

afterEach(() => {
  closeOverlay();
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function editor() {
  return waitFor(() => named<HTMLInputElement>('input', 'Rename session'));
}

function sidebarLink() {
  return document.querySelector<HTMLAnchorElement>(`nav a[href="${route}"]`);
}

function tab() {
  return waitFor(() => document.querySelector<HTMLButtonElement>(header));
}

async function beginFromMenu(): Promise<HTMLInputElement> {
  const button = await waitFor(() => named<HTMLButtonElement>('nav button', `${original} actions`));
  button.focus();
  press(button, 'ArrowDown');
  const action = await waitFor(() => named<HTMLButtonElement>('[role="menuitem"]', 'Rename'));
  click(action);
  return editor();
}

function doubleClick(element: HTMLElement): void {
  act(() => {
    element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }));
  });
}

async function openPalette() {
  press(document.activeElement ?? document.body, 'k', { ctrlKey: true });
  return waitFor(() =>
    document.querySelector<HTMLInputElement>(
      '[aria-label="Command palette"] input[role="combobox"]',
    ),
  );
}

it('renames from the sidebar and updates the open tab, palette, and Home', async () => {
  let detail = sessionDetail(worker);
  const app = await renderApp({
    route,
    respond: ({ method, pathname, searchParams, body }) => {
      if (pathname === `/api${route}`) {
        if (method === 'PATCH') detail = patchedSession(detail, body);
        if (method === 'PATCH' || method === 'GET') return json(200, detail);
      }
      if (
        method !== 'GET' ||
        pathname !== '/api/sessions' ||
        searchParams.get('archived') === 'true'
      ) {
        return undefined;
      }
      const scope = searchParams.get('projectId');
      return json(
        200,
        workers
          .map(({ summary }) => (summary.id === detail.id ? detail : summary))
          .filter((summary) => scope === null || (summary.projectId ?? 'none') === scope),
      );
    },
  });
  const input = await beginFromMenu();
  await waitFor(() => focused() === input);
  expect(input.value).toBe(original);
  expect(input.maxLength).toBe(MAX_SESSION_TITLE_LENGTH);
  expect(input.selectionStart).toBe(0);
  expect(input.selectionEnd).toBe(original.length);
  typeInto(input, '  Trace the power curve  ');
  press(input, 'Enter');
  await waitFor(() => app.requests.some(({ method }) => method === 'PATCH'));
  expect(app.requests.find(({ method }) => method === 'PATCH')).toEqual({
    method: 'PATCH',
    path: `/api${route}`,
    body: { title: 'Trace the power curve' },
  });
  await waitFor(() => sidebarLink()?.textContent.includes('Trace the power curve'));
  await waitFor(() =>
    document.querySelector(header)?.textContent.includes('Trace the power curve'),
  );

  const search = await openPalette();
  typeInto(search, 'Trace the power curve');
  await waitFor(() =>
    [...document.querySelectorAll('[role="option"]')].some((row) =>
      row.textContent.includes('Trace the power curve'),
    ),
  );
  press(search, 'Escape');
  app.resize(390);
  await act(async () => {
    await app.router.navigate({ to: '/' });
  });
  await waitFor(() =>
    document
      .querySelector(`main a[href="${route}"]`)
      ?.textContent.includes('Trace the power curve'),
  );
});

it('renames from the desktop tab and saves on blur', async () => {
  const app = await renderApp({ route });
  doubleClick(await tab());
  const input = await editor();
  await waitFor(() => focused() === input);
  typeInto(input, 'Inspect the oscilloscope');
  act(() => {
    input.blur();
  });
  await waitFor(() =>
    document.querySelector(header)?.textContent.includes('Inspect the oscilloscope'),
  );
  await waitFor(() => app.requests.some(({ method }) => method === 'PATCH'));
  expect(app.requests.filter(({ method }) => method === 'PATCH')).toEqual([
    { method: 'PATCH', path: `/api${route}`, body: { title: 'Inspect the oscilloscope' } },
  ]);
});

it('uses the same editor from the command palette and returns focus on Escape', async () => {
  const app = await renderApp({ route, mobile: true });
  await tab();
  const search = await openPalette();
  typeInto(search, 'Rename session');
  await waitFor(() =>
    document
      .querySelector('[role="option"][aria-selected="true"]')
      ?.textContent.includes('Rename session'),
  );
  press(search, 'Enter');
  const input = await editor();
  await waitFor(() => focused() === input);
  expect(input.closest('header')).not.toBeNull();
  typeInto(input, 'Discard this title');
  press(input, 'Escape');
  const control = await tab();
  await waitFor(() => focused() === control);
  expect(control.textContent).toContain(original);
  expect(app.requests.some(({ method }) => method === 'PATCH')).toBe(false);

  const again = await openPalette();
  typeInto(again, 'Rename session');
  await waitFor(() =>
    document
      .querySelector('[role="option"][aria-selected="true"]')
      ?.textContent.includes('Rename session'),
  );
  press(again, 'Enter');
  const renamed = await editor();
  await waitFor(() => focused() === renamed);
  typeInto(renamed, 'Rename from the palette');
  press(renamed, 'Enter');
  await waitFor(() =>
    app.requests.some(
      ({ method, body }) =>
        method === 'PATCH' &&
        JSON.stringify(body) === JSON.stringify({ title: 'Rename from the palette' }),
    ),
  );
});

it('cancels empty and unchanged edits', async () => {
  const app = await renderApp({ route });
  const control = await tab();
  press(control, 'F2');
  const input = await editor();
  await waitFor(() => focused() === input);
  typeInto(input, '   ');
  press(input, 'Enter');
  const unchanged = await tab();
  press(unchanged, 'F2');
  const same = await editor();
  await waitFor(() => focused() === same);
  act(() => {
    same.blur();
  });
  expect(app.requests.some(({ method }) => method === 'PATCH')).toBe(false);
  expect((await tab()).textContent).toContain(original);
});

it('holds the optimistic title through a status frame and rolls back a refusal', async () => {
  let respond: (() => void) | undefined;
  const answer = new Promise<void>((resolve) => {
    respond = resolve;
  });
  try {
    const app = await renderApp({
      route,
      respond: async ({ method, pathname }) => {
        if (method !== 'PATCH' || pathname !== `/api${route}`) return undefined;
        await answer;
        return error(403, 'Forbidden', 'Only invited people can rename this session.');
      },
    });
    const control = await tab();
    press(control, 'F2');
    const input = await editor();
    typeInto(input, 'A tentative title');
    press(input, 'Enter');
    await waitFor(() => document.querySelector(header)?.textContent.includes('A tentative title'));
    await waitFor(() => app.requests.some(({ method }) => method === 'PATCH'));
    await waitFor(() => sidebarLink()?.textContent.includes('A tentative title'));
    const stream = await waitFor(() =>
      app.streams.find((entry) => entry.url.includes(worker.summary.id)),
    );
    act(() => {
      stream.send('status', sessionDetail(worker));
    });
    expect(document.querySelector(header)?.textContent).toContain('A tentative title');
    expect(sidebarLink()?.textContent).toContain('A tentative title');
    respond?.();
    await waitFor(() =>
      document.querySelector('[role="alert"]')?.textContent.includes('Only invited people'),
    );
    expect((await tab()).textContent).toContain(original);
    expect(sidebarLink()?.textContent).toContain(original);
  } finally {
    respond?.();
  }
});

it('hides rename in the header, sidebar, and palette for a watch-only user', async () => {
  const path = sharedSessionPath('viewer');
  const id = path.split('/').at(-1) ?? '';
  const fixture = sharedSessionStreams()[id];
  if (fixture === undefined) throw new Error('Missing watch-only fixture');
  await renderApp({
    route: path,
    respond: ({ method, pathname, searchParams }) => {
      if (method !== 'GET' || pathname !== '/api/sessions') return undefined;
      const scope = searchParams.get('projectId');
      if (scope !== null && scope !== fixture.status.projectId) return undefined;
      return json(200, [fixture.status, ...workers.map(({ summary }) => summary)]);
    },
  });
  expect(document.querySelector(header)).toBeNull();
  const trigger = await waitFor(() =>
    named<HTMLButtonElement>('nav button', 'Update the star trails actions'),
  );
  click(trigger);
  await waitFor(() => document.querySelector('[role="menu"]'));
  expect(named('[role="menuitem"]', 'Rename')).toBeNull();
  press(document.activeElement ?? document.body, 'Escape');
  const search = await openPalette();
  typeInto(search, 'Rename session');
  await waitFor(() => document.querySelector('[aria-label="Command palette"] [role="status"]'));
  expect(named('[role="option"]', 'Rename session')).toBeNull();
});
