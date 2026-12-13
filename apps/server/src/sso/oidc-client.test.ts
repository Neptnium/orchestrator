import { describe, expect, it } from 'vitest';
import {
  emailAuthorityOf,
  emailOf,
  GOOGLE_ISSUER,
  isAuthoritativeEmail,
  OidcClient,
} from './oidc-client.js';

describe('emailOf', () => {
  it('reads a verified email, lower-cased', () => {
    expect(emailOf({ email: 'You@Example.COM', email_verified: true })).toEqual({
      email: 'you@example.com',
      verified: true,
    });
    expect(emailOf({ email: 'you@example.com', email_verified: 'true' }).verified).toBe(true);
  });

  it('accepts the email domain owner claim of Microsoft Entra ID', () => {
    expect(emailOf({ email: 'you@example.com', xms_edov: true }).verified).toBe(true);
    expect(emailOf({ email: 'you@example.com', xms_edov: false }).verified).toBe(false);
  });

  it('reads anything else as unverified or missing', () => {
    expect(emailOf({ email: 'you@example.com' }).verified).toBe(false);
    expect(emailOf({ email: 'you@example.com', email_verified: 'yes' }).verified).toBe(false);
    expect(emailOf({ email: 'not an address', email_verified: true })).toEqual({
      email: null,
      verified: false,
    });
    expect(emailOf({ email_verified: true })).toEqual({ email: null, verified: false });
  });
});

describe('email authority', () => {
  it('applies Google’s rules to Google’s issuer only', () => {
    expect(emailAuthorityOf(GOOGLE_ISSUER)).toBe('google');
    expect(emailAuthorityOf(`${GOOGLE_ISSUER}/`)).toBe('google');
    expect(emailAuthorityOf('https://example.okta.com')).toBe('provider');
    expect(emailAuthorityOf('https://accounts.google.com.example.com')).toBe('provider');
  });

  it('trusts Google for Gmail addresses and Workspace accounts only', () => {
    expect(isAuthoritativeEmail('google', 'you@gmail.com', {})).toBe(true);
    expect(isAuthoritativeEmail('google', 'you@acme.test', { hd: 'acme.test' })).toBe(true);
    expect(isAuthoritativeEmail('google', 'you@acme.test', {})).toBe(false);
    expect(isAuthoritativeEmail('google', 'you@acme.test', { hd: '' })).toBe(false);
    expect(isAuthoritativeEmail('google', 'you@gmail.com.evil.test', {})).toBe(false);
  });

  it('trusts other providers for every verified address', () => {
    expect(isAuthoritativeEmail('provider', 'you@acme.test', {})).toBe(true);
  });
});

describe('OidcClient.authorizationUrl', () => {
  it('asks for the code flow with PKCE S256, state, nonce and the openid scope', () => {
    const url = new URL(
      new OidcClient().authorizationUrl(
        {
          issuer: 'https://idp.example.com',
          authorizationEndpoint: 'https://idp.example.com/authorize?tenant=1',
          tokenEndpoint: 'https://idp.example.com/token',
          jwksUri: 'https://idp.example.com/jwks',
          userinfoEndpoint: null,
          idTokenAlgorithms: ['RS256'],
          tokenEndpointAuthMethod: 'client_secret_basic',
          issuerInCallback: false,
        },
        {
          clientId: 'client',
          redirectUri: 'https://orch.example.com/api/auth/sso/idp/callback',
          state: 'state',
          nonce: 'nonce',
          codeChallenge: 'challenge',
        },
      ),
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      tenant: '1',
      response_type: 'code',
      client_id: 'client',
      redirect_uri: 'https://orch.example.com/api/auth/sso/idp/callback',
      scope: 'openid email profile',
      state: 'state',
      nonce: 'nonce',
      code_challenge: 'challenge',
      code_challenge_method: 'S256',
    });
  });
});
