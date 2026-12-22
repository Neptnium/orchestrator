// @vitest-environment jsdom
import {
  SIGN_IN_SETTINGS_PAGE_PATH,
  SSO_PROVIDERS_PATH,
  SSO_SETTINGS_PAGE_PATH,
  ssoProviderPath,
} from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { account } from '../../../test/fixtures/v2/auth/account.ts';
import { error, json } from '../../../test/fixtures/v2/responses.ts';
import { ssoProviders } from '../../../test/fixtures/v2/sso/data.ts';
import { NEW_SSO_PROVIDER_ID, ssoError } from '../../../test/fixtures/v2/sso/fixtures.ts';
import { checkNewProvider, parseDomains, suggestSlug } from './format';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const OKTA = ssoProviders[0]!;

/** The provider cards, by their heading. */
function cardNames(): string[] {
  return Array.from(document.querySelectorAll('ul[aria-label="Identity providers"] h4')).map(
    (heading) => heading.textContent,
  );
}

/** The card of a provider. */
function card(name: string): HTMLElement {
  const heading = Array.from(
    document.querySelectorAll('ul[aria-label="Identity providers"] h4'),
  ).find((entry) => entry.textContent === name);
  const item = heading?.closest('li');
  if (item === null || item === undefined) throw new Error(`No card ${name}`);
  return item;
}

/**
 * The new provider form. Sign-in also has the login lifetime form, above it,
 * which is not labelled by a heading.
 */
const PROVIDER_FORM = 'form[aria-labelledby]';

/** Opens the page and waits for the list. */
async function openPage(
  options: Parameters<typeof renderApp>[0] = { route: SSO_SETTINGS_PAGE_PATH },
) {
  const app = await renderApp(options);
  await waitFor(() => document.querySelector('ul[aria-label="Identity providers"]'));
  return app;
}

/**
 * Finds a button by accessible name inside an element.
 *
 * @param root - The element, or a selector of it.
 * @param name - Accessible name.
 * @returns The button.
 */
function buttonIn(root: ParentNode | string, name: string): HTMLButtonElement {
  const scope = typeof root === 'string' ? document.querySelector(root) : root;
  const found = Array.from(scope?.querySelectorAll('button') ?? []).find(
    (candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent.trim()) === name,
  );
  if (found === undefined) throw new Error(`No button named "${name}"`);
  return found;
}

/** Every input's value on the page. */
function inputValues(): string[] {
  return Array.from(document.querySelectorAll('input')).map((input) => input.value);
}

describe('the single sign-on page', () => {
  it('is the Single sign-on tab of Sign-in, in the instance settings', async () => {
    // The former address opens Sign-in.
    const { router } = await openPage();
    expect(router.state.location.pathname).toBe(SIGN_IN_SETTINGS_PAGE_PATH);
    const sections = document.querySelector('nav[aria-label="Settings sections"]');
    expect(sections?.querySelector('a[aria-current="page"]')?.textContent).toBe('Sign-in');
    expect(named('nav[aria-label="Settings sections"] a', 'Source control')).not.toBeNull();
    expect(document.querySelector('main h2')?.textContent).toBe('Sign-in');
    expect(
      document.querySelector('main nav[aria-label="Sign-in tabs"] a[aria-current="page"]')
        ?.textContent,
    ).toBe('Single sign-on');
  });

  it('lists the providers with what an admin needs to set them up', async () => {
    await openPage();
    expect(cardNames()).toEqual(['Okta', 'Keycloak']);
    const okta = card('Okta');
    expect(okta.textContent).toContain('https://example.okta.com');
    expect(okta.textContent).toContain('https://orch.example.com/api/auth/sso/okta/callback');
    expect(okta.textContent).toContain('orchestrator-okta');
    expect(okta.textContent).toContain('Created for example.com');
    expect(okta.textContent).toContain('3 accounts');
    const keycloak = card('Keycloak');
    expect(keycloak.textContent).toContain('None: only accounts that already exist can sign in');
    expect(keycloak.textContent).toContain('Off for its accounts and domains (not for the admin)');
    expect(hasText('2 providers')).toBe(true);
  });

  it('adds a provider: suggests the slug, shows the callback URL, and sends the secret once', async () => {
    const { requests } = await openPage();
    click(button('Add provider'));
    await waitFor(() => field('Display name'));
    typeInto(field<HTMLInputElement>('Display name')!, 'Google Workspace');
    expect(field<HTMLInputElement>('Slug')?.value).toBe('google-workspace');
    expect(hasText('https://orch.example.com/api/auth/sso/google-workspace/callback')).toBe(true);
    typeInto(field<HTMLInputElement>('Issuer URL')!, 'https://accounts.google.com/');
    typeInto(field<HTMLInputElement>('Client ID')!, 'client-123.apps.googleusercontent.com');
    typeInto(field<HTMLInputElement>('Client secret')!, 'fake-client-secret-for-tests');
    typeInto(field<HTMLInputElement>('Allowed email domains')!, 'Example.com, @acme.io acme.io');
    const toggle = document.querySelector<HTMLButtonElement>(`${PROVIDER_FORM} [role="switch"]`);
    if (toggle === null) throw new Error('No switch');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    click(toggle);
    click(buttonIn(PROVIDER_FORM, 'Add provider'));

    await waitFor(() => cardNames().includes('Google Workspace'));
    expect(
      requests.find((request) => request.method === 'POST' && request.path === SSO_PROVIDERS_PATH)
        ?.body,
    ).toEqual({
      slug: 'google-workspace',
      displayName: 'Google Workspace',
      issuer: 'https://accounts.google.com/',
      clientId: 'client-123.apps.googleusercontent.com',
      clientSecret: 'fake-client-secret-for-tests',
      allowedDomains: ['example.com', 'acme.io'],
      passwordLogin: false,
    });
    expect(document.querySelector(PROVIDER_FORM)).toBeNull();
    expect(inputValues()).not.toContain('fake-client-secret-for-tests');
    expect(card('Google Workspace').textContent).toContain('Created for example.com, acme.io');
    expect(document.activeElement?.textContent).toBe('Identity providers');
    expect(hasText('Google Workspace added.')).toBe(true);
    expect(NEW_SSO_PROVIDER_ID).toBeDefined();
  });

  it('checks a draft before sending it', async () => {
    const { requests } = await openPage();
    click(button('Add provider'));
    await waitFor(() => field('Display name'));
    typeInto(field<HTMLInputElement>('Issuer URL')!, 'http://idp.example.com');
    typeInto(field<HTMLInputElement>('Allowed email domains')!, 'example.com, *.acme.io');
    click(buttonIn(PROVIDER_FORM, 'Add provider'));
    await waitFor(() => hasText('Enter the name the login page shows'));
    expect(hasText('Use lower-case letters, digits and hyphens, starting with a letter')).toBe(
      true,
    );
    expect(hasText('Enter the issuer URL: https://')).toBe(true);
    expect(hasText('Enter the client ID')).toBe(true);
    expect(hasText('Enter the client secret')).toBe(true);
    expect(hasText('“*.acme.io” is not a domain name')).toBe(true);
    expect(requests.some((request) => request.method === 'POST')).toBe(false);
  });

  it('shows why the server refused a provider and asks for the secret again', async () => {
    await openPage({
      route: SSO_SETTINGS_PAGE_PATH,
      respond: (request) =>
        request.method === 'POST' && request.pathname === SSO_PROVIDERS_PATH
          ? ssoError(
              'discovery_failed',
              'The discovery document announces the issuer https://accounts.google.com, not https://accounts.google.com/x: enter that issuer URL',
            )
          : undefined,
    });
    click(button('Add provider'));
    await waitFor(() => field('Display name'));
    typeInto(field<HTMLInputElement>('Display name')!, 'Google');
    typeInto(field<HTMLInputElement>('Issuer URL')!, 'https://accounts.google.com/x');
    typeInto(field<HTMLInputElement>('Client ID')!, 'client');
    typeInto(field<HTMLInputElement>('Client secret')!, 'fake-client-secret-for-tests');
    click(buttonIn(PROVIDER_FORM, 'Add provider'));
    await waitFor(() => hasText('Enter the client secret again to retry.'));
    expect(
      hasText(
        'The issuer’s discovery document could not be used: The discovery document announces the issuer https://accounts.google.com',
      ),
    ).toBe(true);
    expect(field<HTMLInputElement>('Client secret')?.value).toBe('');
    expect(cardNames()).toEqual(['Okta', 'Keycloak']);
  });

  it('edits a provider without its fixed fields, and keeps the secret unless one is typed', async () => {
    const { requests } = await openPage();
    click(buttonIn(card('Okta'), 'Edit'));
    await waitFor(() => field('Display name'));
    expect(hasText('Edit Okta')).toBe(true);
    expect(field('Slug')).toBeNull();
    expect(field('Issuer URL')).toBeNull();
    expect(field('Client ID')).toBeNull();
    expect(hasText('https://example.okta.com')).toBe(true);
    expect(field<HTMLInputElement>('Allowed email domains')?.value).toBe('example.com');
    expect(field<HTMLInputElement>('Client secret')?.value).toBe('');
    typeInto(field<HTMLInputElement>('Display name')!, 'Okta (staff)');
    click(button('Save changes'));
    await waitFor(() => cardNames().includes('Okta (staff)'));
    const patch = requests.find((request) => request.method === 'PATCH');
    expect(patch?.path).toBe(ssoProviderPath(OKTA.id));
    expect(patch?.body).toEqual({
      displayName: 'Okta (staff)',
      allowedDomains: ['example.com'],
      passwordLogin: true,
    });
  });

  it('removes a provider after confirming', async () => {
    const { requests } = await openPage();
    click(button('Remove Okta'));
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'));
    expect(dialog.textContent).toContain('Remove Okta?');
    expect(dialog.textContent).toContain('The accounts stay');
    click(button('Remove'));
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    await waitFor(() => !cardNames().includes('Okta'));
    expect(
      requests.some(
        (request) => request.method === 'DELETE' && request.path === ssoProviderPath(OKTA.id),
      ),
    ).toBe(true);
    expect(hasText('Okta removed.')).toBe(true);
  });

  it('turns adding off without an encryption key', async () => {
    await openPage({ route: SSO_SETTINGS_PAGE_PATH, mock: { ssoEncryption: false } });
    expect(hasText('This server has no encryption key (ORCH_ENVIRONMENT_KEY)')).toBe(true);
    expect(button('Add provider').disabled).toBe(true);
  });

  it('shows an empty list as such', async () => {
    await renderApp({ route: SSO_SETTINGS_PAGE_PATH, mock: { ssoProviders: [] } });
    await waitFor(() => hasText('No identity provider yet.'));
    expect(hasText('0 providers')).toBe(true);
  });

  it.each([
    [
      'an account that is not an admin',
      { mock: {}, respond: { ...account, admin: false } },
      'Only an admin can manage identity providers.',
    ],
    [
      'a refusal of the server',
      { mock: { ssoState: 'forbidden' as const } },
      'Only an admin can manage identity providers.',
    ],
    [
      'a server from before single sign-on',
      { mock: { ssoState: 'missing' as const } },
      'This server does not offer single sign-on yet.',
    ],
  ])('says so to %s', async (_case, scenario, text) => {
    const me = 'respond' in scenario ? scenario.respond : undefined;
    await renderApp({
      route: SSO_SETTINGS_PAGE_PATH,
      mock: scenario.mock,
      respond: (request) =>
        me !== undefined && request.pathname === '/api/auth/me' ? json(200, me) : undefined,
    });
    await waitFor(() => hasText(text));
    expect(named('button', 'Add provider')).toBeNull();
  });

  it('offers to retry a failed load', async () => {
    let fail = true;
    await renderApp({
      route: SSO_SETTINGS_PAGE_PATH,
      respond: (request) =>
        fail && request.pathname === SSO_PROVIDERS_PATH
          ? error(500, 'Internal Server Error', 'Boom')
          : undefined,
    });
    await waitFor(() => hasText('Could not load the identity providers: Boom'));
    fail = false;
    click(button('Retry'));
    await waitFor(() => document.querySelector('ul[aria-label="Identity providers"]'));
  });
});

describe('the provider draft', () => {
  it('suggests a slug from a display name', () => {
    expect(suggestSlug('Microsoft Entra ID')).toBe('microsoft-entra-id');
    expect(suggestSlug('  Équipe Keycloak! ')).toBe('equipe-keycloak');
    expect(suggestSlug('365 Okta')).toBe('okta');
    expect(suggestSlug('!!!')).toBe('');
    expect(suggestSlug('a'.repeat(40))).toHaveLength(32);
  });

  it('reads domains separated by commas, spaces or new lines', () => {
    expect(parseDomains('Example.com,acme.io\n@eu.acme.io  example.com')).toEqual({
      domains: ['example.com', 'acme.io', 'eu.acme.io'],
    });
    expect(parseDomains('')).toEqual({ domains: [] });
    expect(parseDomains('example.com you@acme.io')).toEqual({ invalid: 'you@acme.io' });
  });

  it('builds the request of a valid draft', () => {
    expect(
      checkNewProvider({
        displayName: ' Okta ',
        slug: 'okta',
        issuer: ' https://example.okta.com ',
        clientId: ' abc ',
        clientSecret: 's',
        domains: 'example.com',
        passwordLogin: true,
      }),
    ).toEqual({
      request: {
        slug: 'okta',
        displayName: 'Okta',
        issuer: 'https://example.okta.com',
        clientId: 'abc',
        clientSecret: 's',
        allowedDomains: ['example.com'],
        passwordLogin: true,
      },
      problems: null,
    });
  });
});
