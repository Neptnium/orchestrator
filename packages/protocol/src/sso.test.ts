import { describe, expect, it } from 'vitest';
import {
  CreateSsoProviderRequestSchema,
  emailDomain,
  isAllowedSsoUrl,
  isLoopbackHostname,
  isSafeRedirectPath,
  normalizeSsoIssuer,
  SsoAllowedDomainsSchema,
  ssoCallbackPath,
  SsoLoginErrorCodeSchema,
  ssoLoginErrorUrl,
  ssoProviderPath,
  SsoProviderSchema,
  SsoProviderSlugSchema,
  ssoStartPath,
  SsoStartSchema,
  UpdateSsoProviderRequestSchema,
} from './index.js';

describe('issuer URLs', () => {
  it('normalizes an https issuer and drops a trailing slash', () => {
    expect(normalizeSsoIssuer(' https://accounts.google.com/ ')).toBe(
      'https://accounts.google.com',
    );
    expect(normalizeSsoIssuer('https://kc.example.com/realms/acme')).toBe(
      'https://kc.example.com/realms/acme',
    );
    expect(normalizeSsoIssuer('https://login.microsoftonline.com/tenant/v2.0')).toBe(
      'https://login.microsoftonline.com/tenant/v2.0',
    );
  });

  it('accepts http only on a loopback host', () => {
    expect(normalizeSsoIssuer('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(normalizeSsoIssuer('http://localhost:8080/realms/dev')).toBe(
      'http://localhost:8080/realms/dev',
    );
    expect(normalizeSsoIssuer('http://keycloak:8080/realms/dev')).toBeNull();
    expect(normalizeSsoIssuer('http://10.0.0.5')).toBeNull();
  });

  it('refuses a query, a fragment, credentials and other schemes', () => {
    expect(normalizeSsoIssuer('https://idp.example.com?tenant=1')).toBeNull();
    expect(normalizeSsoIssuer('https://idp.example.com/?')).toBeNull();
    expect(normalizeSsoIssuer('https://idp.example.com#x')).toBeNull();
    expect(normalizeSsoIssuer('https://user:pw@idp.example.com')).toBeNull();
    expect(normalizeSsoIssuer('ftp://idp.example.com')).toBeNull();
    expect(normalizeSsoIssuer('')).toBeNull();
    expect(normalizeSsoIssuer(`https://idp.example.com/${'a'.repeat(500)}`)).toBeNull();
  });

  it('knows loopback hosts', () => {
    expect(isLoopbackHostname('localhost')).toBe(true);
    expect(isLoopbackHostname('127.0.0.1')).toBe(true);
    expect(isLoopbackHostname('[::1]')).toBe(true);
    expect(isLoopbackHostname('128.0.0.1')).toBe(false);
    expect(isLoopbackHostname('localhost.example.com')).toBe(false);
    expect(isAllowedSsoUrl(new URL('http://[::1]:9000/token'))).toBe(true);
    expect(isAllowedSsoUrl(new URL('http://example.com/token'))).toBe(false);
  });
});

describe('domains', () => {
  it('lower-cases, trims and de-duplicates allowed domains', () => {
    expect(SsoAllowedDomainsSchema.parse([' Example.COM ', 'example.com', 'eu.acme.io'])).toEqual([
      'example.com',
      'eu.acme.io',
    ]);
  });

  it('refuses an email address, a wildcard or a bare label', () => {
    for (const bad of ['you@example.com', '*.example.com', 'localhost', 'exa mple.com', '']) {
      expect(SsoAllowedDomainsSchema.safeParse([bad]).success, bad).toBe(false);
    }
  });

  it('reads the domain of an email address', () => {
    expect(emailDomain('You@Example.COM')).toBe('example.com');
    expect(emailDomain('"a@b"@example.com')).toBe('example.com');
    expect(emailDomain('nobody')).toBe('');
  });
});

describe('provider requests', () => {
  const create = {
    slug: 'okta',
    displayName: ' Okta ',
    issuer: 'https://acme.okta.com/',
    clientId: 'client-1',
    clientSecret: 'fake-client-secret',
  };

  it('fills in the defaults of a new provider', () => {
    expect(CreateSsoProviderRequestSchema.parse(create)).toEqual({
      slug: 'okta',
      displayName: 'Okta',
      issuer: 'https://acme.okta.com',
      clientId: 'client-1',
      clientSecret: 'fake-client-secret',
      allowedDomains: [],
      passwordLogin: true,
    });
  });

  it('refuses unknown fields and a bad slug', () => {
    expect(CreateSsoProviderRequestSchema.safeParse({ ...create, extra: 1 }).success).toBe(false);
    for (const slug of ['Okta', '1okta', 'ok_ta', '', 'a'.repeat(33)]) {
      expect(SsoProviderSlugSchema.safeParse(slug).success, slug).toBe(false);
    }
  });

  it('does not let an update change the issuer, the client id or the slug', () => {
    for (const fixed of [{ issuer: 'https://x.example.com' }, { clientId: 'c' }, { slug: 's' }]) {
      expect(UpdateSsoProviderRequestSchema.safeParse(fixed).success).toBe(false);
    }
    expect(UpdateSsoProviderRequestSchema.parse({ passwordLogin: false })).toEqual({
      passwordLogin: false,
    });
  });

  it('refuses a provider answer that carries a secret', () => {
    const provider = {
      id: '00000000-0000-4000-8000-000000000001',
      slug: 'okta',
      displayName: 'Okta',
      issuer: 'https://acme.okta.com',
      clientId: 'client-1',
      allowedDomains: [],
      passwordLogin: true,
      callbackUrl: 'https://orch.example.com/api/auth/sso/okta/callback',
      linkedAccounts: 0,
      createdAt: '2026-12-13T10:00:00.000Z',
      updatedAt: '2026-12-13T10:00:00.000Z',
    };
    expect(SsoProviderSchema.safeParse(provider).success).toBe(true);
    expect(SsoProviderSchema.safeParse({ ...provider, clientSecret: 'x' }).success).toBe(false);
  });
});

describe('routes', () => {
  it('builds the paths of a provider', () => {
    expect(ssoStartPath('okta')).toBe('/api/auth/sso/okta/start');
    expect(ssoCallbackPath('okta')).toBe('/api/auth/sso/okta/callback');
    expect(ssoProviderPath('00000000-0000-4000-8000-000000000001')).toBe(
      '/api/sso/providers/00000000-0000-4000-8000-000000000001',
    );
    expect(() => ssoCallbackPath('../x')).toThrow();
  });

  it('reads an unknown sign-in error as internal', () => {
    expect(SsoLoginErrorCodeSchema.parse('domain_not_allowed')).toBe('domain_not_allowed');
    expect(SsoLoginErrorCodeSchema.parse('from_a_newer_server')).toBe('internal');
    expect(ssoLoginErrorUrl('denied')).toBe('/login?sso_error=denied');
  });

  it('keeps redirects on this site', () => {
    expect(isSafeRedirectPath('/sessions/1?x=2')).toBe(true);
    for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', 'x', '/a\nb']) {
      expect(isSafeRedirectPath(bad), bad).toBe(false);
    }
  });

  it('accepts only web authorization URLs', () => {
    expect(
      SsoStartSchema.safeParse({ authorizationUrl: 'https://idp.example.com/authorize?x=1' })
        .success,
    ).toBe(true);
    expect(SsoStartSchema.safeParse({ authorizationUrl: 'javascript:alert(1)' }).success).toBe(
      false,
    );
  });
});
