// @vitest-environment jsdom
import { AGENTS_SETTINGS_PAGE_PATH, AGENTS_SETTINGS_PATH } from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { account } from '../../../test/fixtures/v2/auth/account';
import { json } from '../../../test/fixtures/v2/responses';

const page = AGENTS_SETTINGS_PAGE_PATH;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function patches(app: Awaited<ReturnType<typeof renderApp>>) {
  return app.requests
    .filter(({ method, path }) => method === 'PATCH' && path === AGENTS_SETTINGS_PATH)
    .map(({ body }) => body);
}

it('is reached from the navigation and shows where each value comes from', async () => {
  const app = await renderApp({ route: '/settings/source-control', mobile: true });
  click(button('Open navigation'));
  click(await waitFor(() => named<HTMLAnchorElement>('nav a', 'Agents and models')));
  const anthropic = await waitFor(() => field<HTMLInputElement>('Anthropic address'));
  expect(app.router.state.location.pathname).toBe(page);
  expect(document.querySelector('main h2')?.textContent).toBe('Agents and models');
  expect(anthropic.value).toBe('https://llm-proxy.example.com/anthropic');
  expect(
    hasText('Imported from ORCH_MODEL_GATEWAY_ANTHROPIC_URL when this setting moved to the app.'),
  ).toBe(true);
  expect(hasText('Overrides the server default of https://api.anthropic.com.')).toBe(true);
  expect(hasText('Server default: https://api.openai.com.')).toBe(true);
  expect(hasText('Server default: Off.')).toBe(true);
  expect(hasText('An agent already running keeps its access until it restarts.')).toBe(true);
  // The routing form of the same page still loads.
  expect(button('Save routes')).toBeTruthy();
});

it('saves the gateway-only switch at once and an address with its trailing slash removed', async () => {
  const app = await renderApp({ route: page });
  const toggle = await waitFor(() =>
    document.querySelector<HTMLButtonElement>('button[role=switch]'),
  );
  click(toggle);
  await waitFor(() => toggle.getAttribute('aria-checked') === 'true');
  expect(patches(app)).toEqual([{ gatewayOnly: true }]);

  typeInto(field('OpenAI address')!, ' https://proxy.example.com/openai/ ');
  click(button('Save addresses'));
  await waitFor(
    () => field<HTMLInputElement>('OpenAI address')?.value === 'https://proxy.example.com/openai',
  );
  expect(patches(app)[1]).toEqual({ openaiBaseUrl: 'https://proxy.example.com/openai' });
  expect(hasText('Overrides the server default of https://api.openai.com.')).toBe(true);
});

it('refuses an address that is not http(s) without sending it', async () => {
  const app = await renderApp({ route: page });
  typeInto(await waitFor(() => field('Anthropic address')), 'ftp://proxy.example.com');
  click(button('Save addresses'));
  await waitFor(() => hasText('Enter an http(s) address without credentials, query or fragment'));
  expect(patches(app)).toEqual([]);
});

it('puts an imported address back to the server default', async () => {
  const app = await renderApp({ route: page });
  click(await waitFor(() => button('Reset the Anthropic address to the server default')));
  await waitFor(
    () => field<HTMLInputElement>('Anthropic address')?.value === 'https://api.anthropic.com',
  );
  expect(patches(app)).toEqual([{ anthropicBaseUrl: null }]);
  expect(hasText('Server default: https://api.anthropic.com.')).toBe(true);
});

it('offers a retry when the settings cannot be read', async () => {
  await renderApp({ route: page, mock: { installationSettingsState: 'failed' } });
  await waitFor(() => hasText('Could not load the model access settings'));
  expect(button('Retry')).toBeTruthy();
});

it('does not request the settings for an account that is not an admin', async () => {
  const app = await renderApp({
    route: page,
    respond: (request) =>
      request.pathname === '/api/auth/me' ? json(200, { ...account, admin: false }) : undefined,
  });
  await waitFor(
    () =>
      document.querySelector('[role=alert]')?.textContent ===
      'Only an admin can manage model routing.',
  );
  expect(app.requests.some(({ path }) => path === AGENTS_SETTINGS_PATH)).toBe(false);
});

it('sends only the address the admin edited, not one another admin changed meanwhile', async () => {
  const otherAdmin = 'https://other-proxy.example.com/anthropic';
  const app = await renderApp({
    route: page,
    respond: (request) => {
      if (request.pathname !== AGENTS_SETTINGS_PATH || request.method !== 'PATCH') return undefined;
      // The server already holds another admin's Anthropic address.
      const body = request.body as Record<string, unknown>;
      return json(200, {
        gatewayOnly: { value: body.gatewayOnly ?? false, defaultValue: false, source: 'user' },
        anthropicBaseUrl: {
          value: otherAdmin,
          defaultValue: 'https://api.anthropic.com',
          source: 'user',
        },
        openaiBaseUrl: {
          value: body.openaiBaseUrl ?? 'https://api.openai.com',
          defaultValue: 'https://api.openai.com',
          source: body.openaiBaseUrl === undefined ? 'default' : 'user',
        },
      });
    },
  });
  const toggle = await waitFor(() =>
    document.querySelector<HTMLButtonElement>('button[role=switch]'),
  );
  click(toggle);
  await waitFor(() => field<HTMLInputElement>('Anthropic address')?.value === otherAdmin);
  typeInto(field('OpenAI address')!, 'https://proxy.example.com/openai');
  click(button('Save addresses'));
  await waitFor(() => patches(app).length === 2);
  expect(patches(app)[1]).toEqual({ openaiBaseUrl: 'https://proxy.example.com/openai' });
});
