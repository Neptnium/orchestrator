import { AGENTS_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';

/**
 * Makes every API answer look as if a newer server build sent it (the
 * mocks carry no build header), and, with the `shot.breakAgents` storage
 * entry, gives the Agents and models settings a shape this bundle cannot
 * read, as a newer server could answer.
 *
 * Runs in the page before it loads, so it is self-contained.
 */
function newerServer(): void {
  const original = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const answer = await original(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(answer.headers);
    headers.set('x-orch-build', 'newer-build');
    const broken =
      window.localStorage.getItem('shot.breakAgents') === '1' &&
      new URL(url, window.location.href).pathname === '/api/settings/agents';
    return new Response(broken ? '{"renamed":"new shape"}' : answer.body, {
      status: answer.status,
      statusText: answer.statusText,
      headers,
    });
  };
}

// The banner over a settings page, on the sign-in page, and a page whose
// answer no longer parses.
export default [
  {
    order: 300,
    shots: [
      {
        name: 'new-version-banner',
        route: AGENTS_SETTINGS_PAGE_PATH,
        mock: { organizationAccount: organizationAccount('owner', true) },
        initScript: newerServer,
        waitFor: 'section[aria-label="New version"]',
      },
      {
        // Outside the signed-in shell: the root layout draws the notice.
        name: 'new-version-login',
        route: '/login',
        authenticated: false,
        initScript: newerServer,
        waitFor: 'section[aria-label="New version"]',
      },
      {
        name: 'new-version-page-reload',
        route: AGENTS_SETTINGS_PAGE_PATH,
        mock: { organizationAccount: organizationAccount('owner', true) },
        storage: { 'shot.breakAgents': '1' },
        initScript: newerServer,
        waitFor: 'text=This page needs a reload after the update.',
      },
    ],
  },
] satisfies readonly ShotGroup[];
