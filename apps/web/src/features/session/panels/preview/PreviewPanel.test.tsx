// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { hasText, named, renderApp, waitFor } from '../../../../../test/app';
import { cleanup, click } from '../../../../../test/dom';
import { workerBySlug } from '../../../../../test/fixtures/v2';
import { organizationAccount } from '../../../../../test/fixtures/v2/organizations/data';
import { json } from '../../../../../test/fixtures/v2/responses';

const sessionId = workerBySlug('sleigh-bus').summary.id;
const path = `/sessions/${sessionId}`;

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function openPanel(): void {
  localStorage.setItem('shell.sidePanelTab', '"preview"');
  localStorage.setItem('shell.sidePanelOpen', 'true');
}

it('shows the empty port list without requesting an access grant', async () => {
  openPanel();
  const app = await renderApp({
    route: path,
    respond: (request) =>
      request.pathname.endsWith('/preview/ports') ? json(200, { ports: [] }) : undefined,
  });
  await waitFor(() => hasText('Start a dev server in the sandbox to see it here.'));
  expect(document.querySelector('iframe')).toBeNull();
  expect(app.requests.some((request) => request.path.endsWith('/preview/grants'))).toBe(false);
});

it('keeps the saved Preview tab closed for a viewer', async () => {
  openPanel();
  const app = await renderApp({
    route: path,
    mock: { organizationAccount: organizationAccount('viewer') },
  });
  expect(named('button', 'Preview')).toBeNull();
  expect(document.querySelector('iframe')).toBeNull();
  expect(app.requests.some((request) => request.path.includes('/preview/'))).toBe(false);
});

it('switches ports, reloads the iframe and opens a separate one-use grant in a new tab', async () => {
  openPanel();
  let grantNumber = 0;
  const replace = vi.fn();
  const tab = { opener: window, closed: false, location: { replace } };
  vi.spyOn(window, 'open').mockImplementation(() => tab as unknown as Window);
  await renderApp({
    route: path,
    respond: (request) => {
      if (request.pathname.endsWith('/preview/ports')) return json(200, { ports: [5173, 8080] });
      if (request.pathname.endsWith('/preview/grants')) {
        const { port } = request.body as { port: number };
        return json(201, {
          url: `https://p${port}-${sessionId}.preview.example.net/.well-known/orch-preview-grant?grant=${++grantNumber}`,
        });
      }
      return undefined;
    },
  });
  const first = await waitFor(() =>
    document.querySelector<HTMLIFrameElement>('iframe[title="Preview on port 5173"]'),
  );
  expect(first.getAttribute('sandbox')).toContain('allow-scripts');
  expect(first.getAttribute('referrerpolicy')).toBe('no-referrer');

  const select = document.querySelector<HTMLSelectElement>('select[id]');
  expect(select?.value).toBe('5173');
  if (select === null) throw new Error('Missing port picker');
  act(() => {
    select.value = '8080';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const second = await waitFor(() =>
    document.querySelector<HTMLIFrameElement>('iframe[title="Preview on port 8080"]'),
  );
  expect(second.src).toContain('p8080-');
  click(await waitFor(() => named('button', 'Reload preview')));
  const reloaded = await waitFor(() => {
    const frame = document.querySelector<HTMLIFrameElement>('iframe[title="Preview on port 8080"]');
    return frame?.src !== second.src ? frame : null;
  });
  expect(reloaded.src).not.toBe(second.src);

  click(await waitFor(() => named('button', 'Open preview in a new tab')));
  await waitFor(() => replace.mock.calls.length > 0);
  expect(tab.opener).toBeNull();
  expect(replace.mock.calls[0]?.[0]).toContain('p8080-');
  expect(replace.mock.calls[0]?.[0]).not.toBe(reloaded.src);
});
