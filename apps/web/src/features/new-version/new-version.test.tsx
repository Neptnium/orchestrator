// @vitest-environment jsdom
import { AGENTS_SETTINGS_PAGE_PATH, AGENTS_SETTINGS_PATH } from '@app/protocol';
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hasText, renderApp, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { json } from '../../../test/fixtures/v2/responses';
import { noteServerBuild, reloadForNewVersion, resetWebBuildForTests } from '../../lib/web-build';

vi.mock('../../lib/web-build', async (original) => ({
  ...(await original<typeof import('../../lib/web-build')>()),
  reloadForNewVersion: vi.fn(),
}));

const banner = () => document.querySelector('section[aria-label="New version"]');

beforeEach(() => {
  resetWebBuildForTests('build-a');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.mocked(reloadForNewVersion).mockClear();
  resetWebBuildForTests(null);
});

it('shows the banner in the shell once the server runs another build, and reloads only on request', async () => {
  await renderApp({ route: AGENTS_SETTINGS_PAGE_PATH });
  await waitFor(() => hasText('Agents and models'));
  expect(banner()).toBeNull();

  act(() => {
    noteServerBuild('build-b');
  });
  await waitFor(banner);
  expect(hasText('A new version is available.')).toBe(true);
  expect(reloadForNewVersion).not.toHaveBeenCalled();

  // Another server still on this build does not take it away.
  act(() => {
    noteServerBuild('build-a');
  });
  expect(banner()).not.toBeNull();

  click(button('Reload'));
  expect(reloadForNewVersion).toHaveBeenCalledOnce();
});

it('says a page needs a reload when its answer no longer parses after the update', async () => {
  noteServerBuild('build-b');
  await renderApp({
    route: AGENTS_SETTINGS_PAGE_PATH,
    respond: ({ pathname }) =>
      pathname === AGENTS_SETTINGS_PATH ? json(200, { renamed: 'new shape' }) : undefined,
  });
  await waitFor(() => hasText('This page needs a reload after the update.'));
  expect(hasText('Unexpected response')).toBe(false);
  expect(banner()).not.toBeNull();
});

it('shows the parse error as before while the builds are the same', async () => {
  await renderApp({
    route: AGENTS_SETTINGS_PAGE_PATH,
    respond: ({ pathname }) =>
      pathname === AGENTS_SETTINGS_PATH ? json(200, { renamed: 'new shape' }) : undefined,
  });
  await waitFor(() => hasText(`Unexpected response from GET ${AGENTS_SETTINGS_PATH}`));
  expect(banner()).toBeNull();
});

it('shows the notice with its Reload on pages outside the signed-in shell, once in the shell', async () => {
  noteServerBuild('build-b');
  await renderApp({ route: '/login', authenticated: false });
  await waitFor(banner);
  click(button('Reload'));
  expect(reloadForNewVersion).toHaveBeenCalledOnce();
  cleanup();

  await renderApp({ route: AGENTS_SETTINGS_PAGE_PATH });
  await waitFor(() => hasText('Agents and models'));
  expect(document.querySelectorAll('section[aria-label="New version"]')).toHaveLength(1);
});
