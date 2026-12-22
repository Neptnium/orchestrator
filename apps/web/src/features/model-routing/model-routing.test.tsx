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
  click(button('Open navigation'));
  // Model routing is part of Agents and models.
  const link = await waitFor(() => named<HTMLAnchorElement>('nav a', 'Agents and models'));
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
  click(button('Save routes'));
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
  // The former addresses open the pages that hold their settings now.
  [page, 'Agents and models'],
  [AUDIT_LOG_SETTINGS_PAGE_PATH, 'Audit log'],
  [SSO_SETTINGS_PAGE_PATH, 'Sign-in'],
  [PERSONAL_TOKENS_SETTINGS_PAGE_PATH, 'Tokens'],
])('highlights the current settings section on %s', async (route, label) => {
  await renderApp({ route });
  const link = await waitFor(() => named<HTMLAnchorElement>('nav a', label));
  expect(link.getAttribute('aria-current')).toBe('page');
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

function chooseProvider(index: number, value: string): void {
  const select = document.querySelectorAll<HTMLSelectElement>('fieldset select')[index]!;
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function heading(text: string): boolean {
  return [...document.querySelectorAll('section h3')].some((h) => h.textContent === text);
}

it('keeps data residency and model mapping out of sight while every provider is direct', async () => {
  await renderApp({
    route: page,
    respond: (request) =>
      request.pathname === MODEL_ROUTING_SETTINGS_PATH
        ? json(200, { anthropic: null, openai: null, allowedRegions: null })
        : undefined,
  });
  await waitFor(() => document.querySelector('fieldset select'));
  expect(heading('Data residency')).toBe(false);

  chooseProvider(0, 'anthropic');
  expect(field('API base URL')).not.toBeNull();
  expect(field('Processing regions')).toBeNull();
  expect(field('Model ID mapping')).toBeNull();
  expect(heading('Data residency')).toBe(false);

  chooseProvider(1, 'azure');
  expect(heading('Data residency')).toBe(true);
  expect(field('Processing regions')).not.toBeNull();
  expect(field('Model ID mapping')).not.toBeNull();
});

it('shows saved residency and mapping values of a direct provider, and saves them unchanged', async () => {
  const saved = {
    anthropic: {
      provider: 'anthropic',
      baseUrl: 'https://eu.anthropic.example.com',
      regions: ['eu-west-1'],
      modelMap: { claude: 'claude-eu' },
    },
    openai: null,
    allowedRegions: ['eu-west-1'],
  };
  const app = await renderApp({
    route: page,
    respond: (request) => {
      if (request.pathname !== MODEL_ROUTING_SETTINGS_PATH) return undefined;
      return request.method === 'PUT' ? json(200, request.body) : json(200, saved);
    },
  });
  await waitFor(() => field('Processing regions'));
  expect(heading('Data residency')).toBe(true);
  expect(field('Allowed regions')?.value).toBe('eu-west-1');
  expect(field('Model ID mapping')?.value).toBe('claude=claude-eu');
  click(button('Save routes'));
  await waitFor(
    () => document.querySelector('[role=status]')?.textContent === 'Model routing saved.',
  );
  expect(
    app.requests.find(
      ({ method, path }) => method === 'PUT' && path === MODEL_ROUTING_SETTINGS_PATH,
    )?.body,
  ).toEqual(saved);
});

it('keeps a restriction turned on in the draft visible after going back to direct providers', async () => {
  await renderApp({
    route: page,
    respond: (request) =>
      request.pathname === MODEL_ROUTING_SETTINGS_PATH
        ? json(200, { anthropic: null, openai: null, allowedRegions: null })
        : undefined,
  });
  await waitFor(() => document.querySelector('fieldset select'));
  chooseProvider(0, 'bedrock');
  click(document.querySelector<HTMLInputElement>('fieldset input[type=checkbox]')!);
  chooseProvider(0, 'default');
  // The draft still restricts model requests: the admin must see it to turn it off.
  expect(heading('Data residency')).toBe(true);
  expect(document.querySelector<HTMLInputElement>('fieldset input[type=checkbox]')?.checked).toBe(
    true,
  );
});
