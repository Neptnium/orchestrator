import {
  CreateSsoProviderRequestSchema,
  SSO_ERROR_HTTP_STATUS,
  SSO_LOGIN_OPTIONS_PATH,
  SSO_OPTIONS_PATH,
  SSO_PROVIDERS_PATH,
  ssoCallbackPath,
  SsoLoginOptionsSchema,
  SsoOptionsSchema,
  SsoProviderListSchema,
  SsoStartSchema,
  UpdateSsoProviderRequestSchema,
  type SsoApiError,
  type SsoErrorCode,
  type SsoLoginProvider,
  type SsoProvider,
} from '@app/protocol';
import type { FixtureContribution, MockApiOptions, MockResponse } from '../contracts.ts';
import { error, json, noContent } from '../responses.ts';
import { FIXTURE_NOW, fixtureId } from '../shared/ids.ts';
import {
  loginProvidersOf,
  SSO_AUTHORIZATION_URL,
  SSO_ORIGIN,
  ssoOptions,
  ssoProviders,
} from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** The providers the login page offers; none by default. */
    ssoLoginProviders?: SsoLoginProvider[];
    /** The providers of the settings page; the samples by default. */
    ssoProviders?: SsoProvider[];
    /**
     * A server state: `missing` (no single sign-on routes, a server from
     * before them), `forbidden` (not an admin).
     */
    ssoState?: 'missing' | 'forbidden';
    /** False: the server has no encryption key; true by default. */
    ssoEncryption?: boolean;
    /** Providers added during the scenario, listed after the others. */
    ssoAdded?: SsoProvider[];
    /** Providers changed during the scenario, by id. */
    ssoChanged?: Record<string, SsoProvider>;
    /** Ids of the providers removed during the scenario. */
    ssoRemoved?: string[];
  }
}

/** Id the mock gives the first provider it creates. */
export const NEW_SSO_PROVIDER_ID = fixtureId(72, 99);

/**
 * A provider settings error answer (`SsoApiError`).
 *
 * @param code - The error code; its HTTP status comes from the protocol.
 * @param message - The message.
 * @returns The response.
 */
export function ssoError(code: SsoErrorCode, message: string): MockResponse {
  const status = SSO_ERROR_HTTP_STATUS[code];
  const body: SsoApiError = { statusCode: status, error: 'Error', message, code };
  return json(status, body);
}

/**
 * The providers of a scenario.
 *
 * @param options - Mock state.
 * @returns The list.
 */
function providers(options: Readonly<MockApiOptions>): SsoProvider[] {
  const removed = new Set(options.ssoRemoved ?? []);
  return [...(options.ssoProviders ?? ssoProviders), ...(options.ssoAdded ?? [])]
    .filter((provider) => !removed.has(provider.id))
    .map((provider) => options.ssoChanged?.[provider.id] ?? provider);
}

/**
 * The refusal of a server state, if any.
 *
 * @param options - Mock state.
 * @returns The response, or null when the routes answer normally.
 */
function stateRefusal(options: Readonly<MockApiOptions>): MockResponse | null {
  if (options.ssoState === 'missing') return error(404, 'Not Found', 'Cannot GET');
  if (options.ssoState === 'forbidden') {
    return ssoError('admin_required', 'Only an admin manages identity providers');
  }
  return null;
}

/** Path of one provider, with its id captured. */
const PROVIDER_PATH = /^\/api\/sso\/providers\/([0-9a-f-]{36})$/;

/** Path of a sign-in start, with the slug captured. */
const START_PATH = /^\/api\/auth\/sso\/([a-z][a-z0-9-]{0,31})\/start$/;

export default {
  samples: [
    { name: 'sso options', schema: SsoOptionsSchema, value: ssoOptions },
    { name: 'sso providers', schema: SsoProviderListSchema, value: ssoProviders },
    {
      name: 'sso login options',
      schema: SsoLoginOptionsSchema,
      value: { providers: loginProvidersOf(ssoProviders) },
    },
    {
      name: 'sso start',
      schema: SsoStartSchema,
      value: { authorizationUrl: SSO_AUTHORIZATION_URL },
    },
  ],
  routes: [
    {
      method: 'GET',
      path: SSO_LOGIN_OPTIONS_PATH,
      public: true,
      respond: (_request, options) => json(200, { providers: options.ssoLoginProviders ?? [] }),
    },
    {
      method: 'POST',
      path: START_PATH,
      public: true,
      respond: (_request, options, [, slug]) =>
        (options.ssoLoginProviders ?? []).some((provider) => provider.slug === slug)
          ? json(200, { authorizationUrl: SSO_AUTHORIZATION_URL })
          : error(404, 'Not Found', 'No such identity provider'),
    },
    {
      method: 'GET',
      path: SSO_OPTIONS_PATH,
      respond: (_request, options) =>
        stateRefusal(options) ??
        json(200, { ...ssoOptions, encryptionAvailable: options.ssoEncryption ?? true }),
    },
    {
      method: 'GET',
      path: SSO_PROVIDERS_PATH,
      respond: (_request, options) => stateRefusal(options) ?? json(200, providers(options)),
    },
    {
      method: 'POST',
      path: SSO_PROVIDERS_PATH,
      respond: (request, options) => {
        const refusal = stateRefusal(options);
        if (refusal !== null) return refusal;
        const parsed = CreateSsoProviderRequestSchema.safeParse(request.body);
        if (!parsed.success) return error(400, 'Bad Request', parsed.error.message);
        const input = parsed.data;
        if (providers(options).some((provider) => provider.slug === input.slug)) {
          return ssoError('already_exists', `The slug ${input.slug} is taken`);
        }
        const created: SsoProvider = {
          id: NEW_SSO_PROVIDER_ID,
          slug: input.slug,
          displayName: input.displayName,
          issuer: input.issuer,
          clientId: input.clientId,
          allowedDomains: input.allowedDomains,
          passwordLogin: input.passwordLogin,
          callbackUrl: `${SSO_ORIGIN}${ssoCallbackPath(input.slug)}`,
          linkedAccounts: 0,
          createdAt: FIXTURE_NOW,
          updatedAt: FIXTURE_NOW,
        };
        return json(201, created);
      },
      update: (response, _request, options) =>
        response.status === 201
          ? { ssoAdded: [...(options.ssoAdded ?? []), JSON.parse(response.body) as SsoProvider] }
          : {},
    },
    {
      method: 'PATCH',
      path: PROVIDER_PATH,
      respond: (request, options, [, id]) => {
        const refusal = stateRefusal(options);
        if (refusal !== null) return refusal;
        const provider = providers(options).find((entry) => entry.id === id);
        if (provider === undefined) return ssoError('not_found', 'No such identity provider');
        const parsed = UpdateSsoProviderRequestSchema.safeParse(request.body);
        if (!parsed.success) return error(400, 'Bad Request', parsed.error.message);
        const { displayName, allowedDomains, passwordLogin } = parsed.data;
        return json(200, {
          ...provider,
          ...(displayName === undefined ? {} : { displayName }),
          ...(allowedDomains === undefined ? {} : { allowedDomains }),
          ...(passwordLogin === undefined ? {} : { passwordLogin }),
          updatedAt: FIXTURE_NOW,
        } satisfies SsoProvider);
      },
      update: (response, _request, options) => {
        if (response.status !== 200) return {};
        const provider = JSON.parse(response.body) as SsoProvider;
        return { ssoChanged: { ...options.ssoChanged, [provider.id]: provider } };
      },
    },
    {
      method: 'DELETE',
      path: PROVIDER_PATH,
      respond: (_request, options, [, id]) =>
        stateRefusal(options) ??
        (providers(options).some((provider) => provider.id === id)
          ? noContent()
          : ssoError('not_found', 'No such identity provider')),
      update: (response, request, options) => {
        const id = PROVIDER_PATH.exec(request.pathname)?.[1];
        return response.status === 204 && id !== undefined
          ? { ssoRemoved: [...(options.ssoRemoved ?? []), id] }
          : {};
      },
    },
  ],
} satisfies FixtureContribution;
