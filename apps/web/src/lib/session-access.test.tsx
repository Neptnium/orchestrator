// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { named, renderApp, waitFor } from '../../test/app';
import { cleanup } from '../../test/dom';
import { organizationAccount } from '../../test/fixtures/v2/organizations/data';
import {
  scopedTeamSessionPath,
  teamWriterSessionPath,
} from '../../test/fixtures/v2/organizations/teams';
import { json } from '../../test/fixtures/v2/responses';

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

it('offers Files and Browser when a team grants session access without project access', async () => {
  const { requests } = await renderApp({
    route: scopedTeamSessionPath,
    mock: { organizationAccount: organizationAccount('member') },
    respond: ({ method, pathname }) =>
      method === 'GET' && /^\/api\/projects\/[^/]+$/.test(pathname)
        ? json(404, { code: 'not_found', message: 'Resource not found' })
        : undefined,
  });
  await waitFor(() => {
    const files = document.querySelector<HTMLButtonElement>('header button[aria-label^="Files"]');
    const browser = named<HTMLButtonElement>('header button', 'Browser');
    expect(files?.disabled).toBe(false);
    expect(browser?.disabled).toBe(false);
    expect(files?.getAttribute('aria-disabled')).not.toBe('true');
    expect(browser?.getAttribute('aria-disabled')).not.toBe('true');
    return true;
  });
  expect(
    requests.some(({ path, method }) => method === 'GET' && /^\/api\/projects\/[^/]+$/.test(path)),
  ).toBe(true);
});

it('shows who sent a prompt when the signed-in writer has a team grant', async () => {
  await renderApp({ route: teamWriterSessionPath });
  const author = await waitFor(() => document.querySelector('span[title="Alex Morgan"]'));
  expect(author.textContent).toBe('Alex Morgan');
});
