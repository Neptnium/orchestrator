// @vitest-environment jsdom
import {
  AUDIT_LOG_SETTINGS_PAGE_PATH,
  MODEL_ROUTING_SETTINGS_PAGE_PATH,
  MODEL_ROUTING_SETTINGS_PATH,
  PERSONAL_TOKENS_SETTINGS_PAGE_PATH,
  SSO_SETTINGS_PAGE_PATH,
} from '@app/protocol';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { field, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { account } from '../../../test/fixtures/v2/auth/account';
import { json } from '../../../test/fixtures/v2/responses';

const page = MODEL_ROUTING_SETTINGS_PAGE_PATH;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('navigates from instance settings and saves provider and residency settings', async () => {
  const app = await renderApp({
    route: '/settings/source-control',
    mobile: true,
    respond: (request) => {
      if (request.pathname !== MODEL_ROUTING_SETTINGS_PATH) return undefined;
      if (request.method === 'PUT') return json(200, request.body);
      return json(200, { anthropic: null, openai: null, allowedRegions: null });
    },
  });
  const link = await waitFor(() => named<HTMLAnchorElement>('nav a', 'Model routing'));
  click(link);
  const provider = await waitFor(() =>
    document.querySelector<HTMLSelectElement>('fieldset select'),
  );
  act(() => {
    provider.value = 'bedrock';
    provider.dispatchEvent(new Event('change', { bubbles: true }));
  });
  typeInto(field('Region')!, 'eu-west-1');
  typeInto(field('Model ID mapping')!, 'claude=anthropic.claude-example-v1:0');
  click(document.querySelector<HTMLInputElement>('fieldset input[type=checkbox]')!);
  typeInto(field('Allowed regions')!, 'eu-west-1');
  click(button('Save settings'));
  await waitFor(
    () => document.querySelector('[role=status]')?.textContent === 'Model routing saved.',
  );
  expect(
    app.requests.find(
      ({ method, path }) => method === 'PUT' && path === MODEL_ROUTING_SETTINGS_PATH,
    )?.body,
  ).toEqual({
    anthropic: {
      provider: 'bedrock',
      region: 'eu-west-1',
      modelMap: { claude: 'anthropic.claude-example-v1:0' },
    },
    openai: null,
    allowedRegions: ['eu-west-1'],
  });
});

it.each([
  page,
  AUDIT_LOG_SETTINGS_PAGE_PATH,
  SSO_SETTINGS_PAGE_PATH,
  PERSONAL_TOKENS_SETTINGS_PAGE_PATH,
])('highlights the account menu on %s', async (route) => {
  await renderApp({ route });
  const trigger = await waitFor(() => named<HTMLButtonElement>('button', 'Account actions'));
  expect(trigger.classList.contains('bg-surface-2!')).toBe(true);
});

it('does not request routing settings for a non-admin', async () => {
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
  expect(app.requests.some(({ path }) => path === MODEL_ROUTING_SETTINGS_PATH)).toBe(false);
});
