import {
  ssoCallbackPath,
  type SsoLoginProvider,
  type SsoOptions,
  type SsoProvider,
} from '@app/protocol';
import { fixtureId, fixtureTime } from '../shared/ids.ts';

/** Origin of the server in the single sign-on fixtures. */
export const SSO_ORIGIN = 'https://orch.example.com';

/** Authorization URL the mock answers a sign-in start with. */
export const SSO_AUTHORIZATION_URL =
  'https://idp.example.com/authorize?response_type=code&client_id=orchestrator';

/** Options of the settings page. */
export const ssoOptions: SsoOptions = { publicOrigin: SSO_ORIGIN, encryptionAvailable: true };

/**
 * Builds a provider as the settings routes answer it.
 *
 * @param n - Index (id and times).
 * @param fields - Fields that differ from the defaults.
 * @returns The provider.
 */
export function ssoProvider(
  n: number,
  fields: Partial<SsoProvider> & Pick<SsoProvider, 'slug' | 'displayName'>,
): SsoProvider {
  return {
    id: fixtureId(72, n),
    issuer: `https://${fields.slug}.idp.example.com`,
    clientId: `orchestrator-${fields.slug}`,
    allowedDomains: [],
    passwordLogin: true,
    callbackUrl: `${SSO_ORIGIN}${ssoCallbackPath(fields.slug)}`,
    linkedAccounts: 0,
    createdAt: fixtureTime(10),
    updatedAt: fixtureTime(10),
    ...fields,
  };
}

/** The providers of the settings page by default: Okta for one domain, and Keycloak. */
export const ssoProviders: SsoProvider[] = [
  ssoProvider(1, {
    slug: 'okta',
    displayName: 'Okta',
    issuer: 'https://example.okta.com',
    allowedDomains: ['example.com'],
    linkedAccounts: 3,
  }),
  ssoProvider(2, {
    slug: 'keycloak',
    displayName: 'Keycloak',
    issuer: 'https://sso.example.com/realms/team',
    passwordLogin: false,
    createdAt: fixtureTime(20),
    updatedAt: fixtureTime(30),
  }),
];

/**
 * The login page's view of providers.
 *
 * @param providers - Providers.
 * @returns Slug and display name of each.
 */
export function loginProvidersOf(providers: readonly SsoProvider[]): SsoLoginProvider[] {
  return providers.map(({ slug, displayName }) => ({ slug, displayName }));
}
