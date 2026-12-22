import { z } from 'zod';
import { ApiErrorSchema } from './api.js';
import { IdSchema, TimestampSchema } from './common.js';

/*
 * Single sign-on with OpenID Connect (docs/protocol.md, "Single sign-on";
 * setup: docs/sso.md). An admin configures identity providers in the
 * instance settings; the login page offers one button per provider. The
 * server is a confidential client using the authorization code flow with
 * PKCE (`S256`), `state` and `nonce`, and validates the ID token itself.
 */

/*
 * Providers.
 */

/**
 * Pattern of a provider's slug: lower-case letters, digits and hyphens,
 * starting with a letter, at most 32 characters.
 *
 * @remarks
 * The slug names the provider in its routes, so each provider has its own
 * callback URL (`ssoCallbackPath`), known before the provider is saved: the
 * admin registers it at the identity provider while creating the client
 * there. Fixed once the provider exists.
 */
export const SSO_PROVIDER_SLUG_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** Schema of a provider's slug ({@link SSO_PROVIDER_SLUG_PATTERN}). */
export const SsoProviderSlugSchema = z
  .string()
  .regex(
    SSO_PROVIDER_SLUG_PATTERN,
    'Use lower-case letters, digits and hyphens, starting with a letter',
  );

/** Most identity providers an instance may have. */
export const MAX_SSO_PROVIDERS = 10;

/** Longest display name of a provider, in characters ("Sign in with <name>"). */
export const MAX_SSO_DISPLAY_NAME_LENGTH = 60;

/** Longest issuer URL, in characters. */
export const MAX_SSO_ISSUER_LENGTH = 500;

/** Longest client id, in characters. */
export const MAX_SSO_CLIENT_ID_LENGTH = 500;

/** Longest client secret, in characters. */
export const MAX_SSO_CLIENT_SECRET_LENGTH = 2000;

/** Most allowed email domains of one provider. */
export const MAX_SSO_ALLOWED_DOMAINS = 50;

/** Scopes the server asks for: the ID token and the email address. */
export const SSO_SCOPES = ['openid', 'email', 'profile'] as const;

/** How long a sign-in may take between its start and the provider's callback, in milliseconds. */
export const SSO_FLOW_TTL_MS = 10 * 60 * 1000;

/** Schema of a provider's display name. */
export const SsoDisplayNameSchema = z.string().trim().min(1).max(MAX_SSO_DISPLAY_NAME_LENGTH);

/**
 * Tells whether a host name is a loopback address (`localhost`,
 * `127.0.0.0/8`, `::1`).
 *
 * @param hostname - Host name as `URL.hostname` gives it (IPv6 in brackets).
 * @returns True for a loopback host.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '[::1]' ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

/**
 * Tells whether a URL may be one of an identity provider's addresses (its
 * issuer or an endpoint its discovery document names).
 *
 * @remarks
 * `https:` only, except on a loopback host (a provider on the server's own
 * machine, the tests' fake provider), where `http:` is accepted too. No user
 * name, password or fragment.
 *
 * @param url - The URL.
 * @returns True when it is acceptable.
 */
export function isAllowedSsoUrl(url: URL): boolean {
  if (url.username !== '' || url.password !== '' || url.hash !== '') return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && isLoopbackHostname(url.hostname);
}

/**
 * Normalizes an issuer URL as an admin typed it.
 *
 * @remarks
 * Trims, drops a trailing slash and refuses a query: discovery appends
 * `/.well-known/openid-configuration` to the issuer (OpenID Connect
 * Discovery 1.0, section 4). The server stores the issuer the discovery
 * document announces, which must equal this one up to a trailing slash.
 *
 * @param text - The issuer URL.
 * @returns The normalized URL, or null when it is not an acceptable issuer
 *   ({@link isAllowedSsoUrl}).
 */
export function normalizeSsoIssuer(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SSO_ISSUER_LENGTH) return null;
  const url = URL.parse(trimmed);
  if (url === null || !isAllowedSsoUrl(url) || url.search !== '' || trimmed.includes('?')) {
    return null;
  }
  return url.href.replace(/\/+$/, '');
}

/** Schema of an issuer URL, normalized ({@link normalizeSsoIssuer}). */
export const SsoIssuerSchema = z.string().transform((text, context) => {
  const normalized = normalizeSsoIssuer(text);
  if (normalized === null) {
    context.addIssue({
      code: 'custom',
      message: 'Enter the issuer URL: https://, without a query (http:// only on localhost)',
    });
    return z.NEVER;
  }
  return normalized;
});

/** Pattern of a domain name: labels of letters, digits and hyphens, a dot between them. */
const DOMAIN_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Schema of an allowed email domain (`example.com`): trimmed, lower-cased,
 * without `@`. Only that exact domain is allowed, not its subdomains.
 */
export const SsoDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(DOMAIN_PATTERN, 'Enter a domain name such as example.com');

/** Schema of a provider's allowed email domains: unique, at most {@link MAX_SSO_ALLOWED_DOMAINS}. */
export const SsoAllowedDomainsSchema = z
  .array(SsoDomainSchema)
  .max(MAX_SSO_ALLOWED_DOMAINS)
  .transform((domains) => [...new Set(domains)]);

/**
 * Returns the domain of an email address, lower-cased.
 *
 * @param email - Email address.
 * @returns What follows the last `@`, or an empty string without one.
 */
export function emailDomain(email: string): string {
  const at = email.lastIndexOf('@');
  return at === -1 ? '' : email.slice(at + 1).toLowerCase();
}

/**
 * Schema of a provider as the instance settings show it, to admins.
 *
 * @remarks
 * Strict: the client secret is write-only and never part of an answer, so a
 * response carrying any field this schema does not know fails instead of
 * being shown. `passwordLogin` false: accounts linked to this provider, and
 * accounts whose email domain is one of its `allowedDomains`, can no longer
 * log in with a password (the first account, the instance's admin, always
 * can). `linkedAccounts`: how many accounts signed in with it.
 */
export const SsoProviderSchema = z.strictObject({
  id: IdSchema,
  slug: SsoProviderSlugSchema,
  displayName: z.string(),
  saml: z.literal(true).optional(),
  /** The issuer, as the provider's discovery document announces it. */
  issuer: z.string(),
  clientId: z.string(),
  allowedDomains: z.array(z.string()),
  passwordLogin: z.boolean(),
  /** The redirect URI to register at the provider (`ssoCallbackPath` on the server's origin). */
  callbackUrl: z.string(),
  linkedAccounts: z.int().nonnegative(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

/** A provider as the instance settings show it. */
export type SsoProvider = z.infer<typeof SsoProviderSchema>;

/** Schema of the provider list, oldest first. */
export const SsoProviderListSchema = z.array(SsoProviderSchema).max(MAX_SSO_PROVIDERS);

/** The provider list. */
export type SsoProviderList = z.infer<typeof SsoProviderListSchema>;

/**
 * Schema of what the settings page needs before it adds a provider.
 *
 * @remarks
 * `publicOrigin`: the origin the server puts in callback URLs (the
 * configured public origin, else the request's). `encryptionAvailable`:
 * false without `ORCH_ENVIRONMENT_KEY`; no provider can be added then (its
 * client secret is sealed with that key).
 */
export const SsoOptionsSchema = z.object({
  publicOrigin: z.string(),
  encryptionAvailable: z.boolean(),
});

/** What the settings page needs before it adds a provider. */
export type SsoOptions = z.infer<typeof SsoOptionsSchema>;

/**
 * Schema of `POST /api/sso/providers`.
 *
 * @remarks
 * The server reads the issuer's discovery document before it stores
 * anything (`discovery_failed` when it cannot). The slug, the issuer and the
 * client id are fixed once the provider exists: account links are keyed by
 * provider and subject, and a subject only means something for one issuer
 * (and, at some providers, one client). To change them, remove the provider
 * and add it again.
 */
export const CreateSsoProviderRequestSchema = z.strictObject({
  slug: SsoProviderSlugSchema,
  displayName: SsoDisplayNameSchema,
  issuer: SsoIssuerSchema,
  clientId: z.string().trim().min(1).max(MAX_SSO_CLIENT_ID_LENGTH),
  clientSecret: z.string().min(1).max(MAX_SSO_CLIENT_SECRET_LENGTH),
  allowedDomains: SsoAllowedDomainsSchema.default([]),
  passwordLogin: z.boolean().default(true),
});

/** Body of `POST /api/sso/providers`. */
export type CreateSsoProviderRequest = z.input<typeof CreateSsoProviderRequestSchema>;

/**
 * Schema of `PATCH /api/sso/providers/:id`: only what may change. A new
 * client secret replaces the stored one; absent keeps it.
 */
export const UpdateSsoProviderRequestSchema = z.strictObject({
  displayName: SsoDisplayNameSchema.optional(),
  clientSecret: z.string().min(1).max(MAX_SSO_CLIENT_SECRET_LENGTH).optional(),
  allowedDomains: SsoAllowedDomainsSchema.optional(),
  passwordLogin: z.boolean().optional(),
});

/** Body of `PATCH /api/sso/providers/:id`. */
export type UpdateSsoProviderRequest = z.input<typeof UpdateSsoProviderRequestSchema>;

/**
 * Error codes of the provider settings routes (JSON answers).
 *
 * @remarks
 * - `admin_required`: the account is not an admin (`Me.admin`).
 * - `not_found`: no such provider.
 * - `encryption_key_missing`: the server has no `ORCH_ENVIRONMENT_KEY`, so it
 *   cannot seal a client secret.
 * - `already_exists`: the slug is taken, or a provider with this issuer and
 *   client id exists.
 * - `limit_reached`: {@link MAX_SSO_PROVIDERS} providers.
 * - `discovery_failed`: the issuer's discovery document could not be read
 *   or is not acceptable (the message says why).
 * - `internal`: anything else.
 */
export const SSO_ERROR_CODES = [
  'admin_required',
  'not_found',
  'encryption_key_missing',
  'already_exists',
  'limit_reached',
  'discovery_failed',
  'internal',
] as const;

/** Schema of a provider settings error code. */
export const SsoErrorCodeSchema = z.enum(SSO_ERROR_CODES);

/** A provider settings error code, see {@link SSO_ERROR_CODES}. */
export type SsoErrorCode = z.infer<typeof SsoErrorCodeSchema>;

/** HTTP status of each provider settings error code. */
export const SSO_ERROR_HTTP_STATUS: Readonly<Record<SsoErrorCode, number>> = {
  admin_required: 403,
  not_found: 404,
  encryption_key_missing: 409,
  already_exists: 409,
  limit_reached: 409,
  discovery_failed: 422,
  internal: 500,
};

/**
 * Schema of the error body of the provider settings routes: the usual API
 * error plus the code. The message never quotes a secret.
 */
export const SsoApiErrorSchema = ApiErrorSchema.extend({ code: SsoErrorCodeSchema });

/** Error body of a refused provider settings request. */
export type SsoApiError = z.infer<typeof SsoApiErrorSchema>;

/*
 * Routes. Under `/api/sso`: the provider settings, admins only. Under
 * `/api/auth/sso`: the sign-in itself, without a login.
 */

/** Root of the provider settings routes. */
export const SSO_API_PATH = '/api/sso';

/** Path of the settings page's options (`GET`, {@link SsoOptionsSchema}). */
export const SSO_OPTIONS_PATH = `${SSO_API_PATH}/options`;

/** Path of the provider list (`GET`) and of adding a provider (`POST`). */
export const SSO_PROVIDERS_PATH = `${SSO_API_PATH}/providers`;

/**
 * Path of one provider: `PATCH` changes it, `DELETE` removes it (204) with
 * its account links (the accounts stay).
 *
 * @param providerId - Provider id.
 * @returns The path, for example `/api/sso/providers/<id>`.
 * @throws ZodError when the id is not a UUID.
 */
export function ssoProviderPath(providerId: string): string {
  return `${SSO_PROVIDERS_PATH}/${IdSchema.parse(providerId)}`;
}

/**
 * Former path of the web app's single sign-on page. The providers are on
 * Sign-in (`/settings/sign-in`); the web app redirects this
 * address there for old links.
 */
export const SSO_SETTINGS_PAGE_PATH = '/settings/sso';

/** Path of the login page's providers (`GET`, {@link SsoLoginOptionsSchema}), without a login. */
export const SSO_LOGIN_OPTIONS_PATH = '/api/auth/sso';

/**
 * Path that starts a sign-in with a provider (`POST`,
 * {@link SsoStartRequestSchema}, answers {@link SsoStartSchema}).
 *
 * @param slug - The provider's slug.
 * @returns The path, for example `/api/auth/sso/okta/start`.
 * @throws ZodError when the slug is not valid.
 */
export function ssoStartPath(slug: string): string {
  return `${SSO_LOGIN_OPTIONS_PATH}/${SsoProviderSlugSchema.parse(slug)}/start`;
}

/**
 * Path of a provider's callback (`GET`, the browser comes back from the
 * provider): the redirect URI to register at the provider, on the server's
 * origin.
 *
 * @param slug - The provider's slug.
 * @returns The path, for example `/api/auth/sso/okta/callback`.
 * @throws ZodError when the slug is not valid.
 */
export function ssoCallbackPath(slug: string): string {
  return `${SSO_LOGIN_OPTIONS_PATH}/${SsoProviderSlugSchema.parse(slug)}/callback`;
}

/*
 * Sign-in.
 */

/** Schema of a provider as the login page shows it: a "Sign in with <name>" button. */
export const SsoLoginProviderSchema = z.object({
  slug: SsoProviderSlugSchema,
  displayName: z.string(),
  saml: z.literal(true).optional(),
});

/** A provider as the login page shows it. */
export type SsoLoginProvider = z.infer<typeof SsoLoginProviderSchema>;

/** Schema of `GET /api/auth/sso`: the providers, oldest first. */
export const SsoLoginOptionsSchema = z.object({
  providers: z.array(SsoLoginProviderSchema).max(MAX_SSO_PROVIDERS + 20),
});

/** What `GET /api/auth/sso` answers. */
export type SsoLoginOptions = z.infer<typeof SsoLoginOptionsSchema>;

/**
 * Tells whether a path is a same-site path of the web app, safe to send the
 * browser to after login.
 *
 * @remarks
 * Starts with one `/`, never `//` or `/\` (both read as another host by
 * browsers), and holds no control character.
 *
 * @param path - The candidate path.
 * @returns True when it is safe.
 */
export function isSafeRedirectPath(path: string): boolean {
  return (
    path.startsWith('/') &&
    !path.startsWith('//') &&
    !path.startsWith('/\\') &&
    // eslint-disable-next-line no-control-regex -- control characters are what this refuses.
    !/[\u0000-\u001f\u007f]/.test(path)
  );
}

/** Schema of a path to open after login ({@link isSafeRedirectPath}), at most 2000 characters. */
export const SafeRedirectPathSchema = z
  .string()
  .max(2000)
  .refine(isSafeRedirectPath, 'Expected a path of this site');

/**
 * Schema of `POST /api/auth/sso/:slug/start`. `redirect` is where the browser
 * goes after the sign-in, `/` when absent.
 */
export const SsoStartRequestSchema = z.object({
  redirect: SafeRedirectPathSchema.optional(),
});

/** Body of `POST /api/auth/sso/:slug/start`. */
export type SsoStartRequest = z.infer<typeof SsoStartRequestSchema>;

/**
 * Schema of the answer of `POST /api/auth/sso/:slug/start`: the provider's
 * authorization URL, where the web app sends the browser. The answer also
 * sets a short-lived HTTP-only cookie that binds the sign-in to this
 * browser.
 */
export const SsoStartSchema = z.object({
  authorizationUrl: z.url({ protocol: /^https?$/ }),
});

/** What `POST /api/auth/sso/:slug/start` answers. */
export type SsoStart = z.infer<typeof SsoStartSchema>;

/**
 * Why a sign-in failed: the callback sends the browser to the login page
 * with `?sso_error=<code>`.
 *
 * @remarks
 * - `state_invalid`: no state, one the server never issued, another
 *   provider's, or a sign-in started in another browser.
 * - `state_expired`: the sign-in took longer than {@link SSO_FLOW_TTL_MS}.
 * - `state_used`: the callback was already used (a reload, a replay).
 * - `denied`: the user refused, or cancelled, at the provider.
 * - `provider_error`: the provider answered the callback with another error.
 * - `provider_unavailable`: the provider failed or did not answer.
 * - `token_invalid`: the provider refused the code, or its ID token failed
 *   validation (signature, issuer, audience, expiry, nonce).
 * - `email_missing`: the provider gave no email address.
 * - `email_unverified`: the provider does not vouch for the email address.
 * - `email_not_authoritative`: the provider verified the address once but is
 *   not authoritative for it (Google: neither a Gmail address nor a Google
 *   Workspace account), so it may not find nor create an account; only an
 *   identity already linked signs in with such an address.
 * - `domain_not_allowed`: no account has this email, and the provider may
 *   not create accounts for its domain.
 * - `identity_conflict`: the account with this email is already linked to
 *   another identity at this provider.
 * - `provider_removed`: the provider was removed during the sign-in.
 * - `internal`: anything else.
 */
export const SSO_LOGIN_ERROR_CODES = [
  'state_invalid',
  'state_expired',
  'state_used',
  'denied',
  'provider_error',
  'provider_unavailable',
  'token_invalid',
  'email_missing',
  'email_unverified',
  'email_not_authoritative',
  'domain_not_allowed',
  'identity_conflict',
  'provider_removed',
  'internal',
] as const;

/** Why a sign-in failed, see {@link SSO_LOGIN_ERROR_CODES}. */
export type SsoLoginErrorCode = (typeof SSO_LOGIN_ERROR_CODES)[number];

/**
 * Schema of a `sso_error` query value. Lenient: a value this client does not
 * know (a newer server's code) reads as `internal`, so the login page still
 * says that the sign-in failed.
 */
export const SsoLoginErrorCodeSchema = z.enum(SSO_LOGIN_ERROR_CODES).catch('internal');

/** Name of the login page's query parameter that carries a {@link SsoLoginErrorCode}. */
export const SSO_LOGIN_ERROR_PARAM = 'sso_error';

/**
 * Builds the login page address a failed sign-in ends on.
 *
 * @param code - Why it failed.
 * @returns `/login?sso_error=<code>`.
 */
export function ssoLoginErrorUrl(code: SsoLoginErrorCode): string {
  return `/login?${new URLSearchParams({ [SSO_LOGIN_ERROR_PARAM]: code }).toString()}`;
}
