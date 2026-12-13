import { createHash, timingSafeEqual } from 'node:crypto';
import { isAllowedSsoUrl, SSO_SCOPES } from '@app/protocol';
import {
  createLocalJWKSet,
  errors as joseErrors,
  type JSONWebKeySet,
  type JWSAlgorithm,
  type JWTPayload,
  jwtVerify,
} from 'jose';
import { z } from 'zod';

/*
 * The relying party side of OpenID Connect, on the standard primitives:
 * discovery (OpenID Connect Discovery 1.0), the authorization code flow with
 * PKCE `S256` (RFC 7636), and ID token validation (OpenID Connect Core 1.0,
 * section 3.1.3.7) with `jose` for the signature and the registered claims.
 *
 * Every call goes to an address of the provider's discovery document, which
 * the admin's issuer URL designates: `https:` (or `http:` on a loopback
 * host), never redirected, with a time limit and a size limit on the answer.
 *
 * The discovery documents and the key sets are cached in memory for a while
 * (they are caches: losing them only costs a fetch). A key set is fetched
 * again, once per validation, when no key matches the ID token's key id:
 * that is how a provider's key rotation reaches the server. Only ID tokens
 * the server itself obtained from the token endpoint are validated, so a
 * caller cannot make the server fetch key sets in a loop with made-up key
 * ids (the sign-ins that lead to a token are single-use and throttled).
 */

/** Time limit of one call to a provider, in milliseconds. */
const OIDC_TIMEOUT_MS = 10_000;

/** Largest answer read from a provider, in bytes. */
const MAX_ANSWER_BYTES = 512 * 1024;

/** How long a discovery document or a key set is reused, in milliseconds. */
const CACHE_TTL_MS = 15 * 60 * 1000;

/** Clock skew tolerated on `exp`, `nbf` and `iat`, in seconds. */
const CLOCK_TOLERANCE_SECONDS = 60;

/**
 * Signature algorithms accepted for ID tokens: asymmetric only. `none` is
 * never accepted (`jose` refuses it), nor the HMAC algorithms keyed with the
 * client secret.
 */
const ASYMMETRIC_ALGORITHMS: readonly JWSAlgorithm[] = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
  'Ed25519',
];

/**
 * Why a call to a provider failed.
 *
 * @remarks
 * - `unavailable`: no answer, a timeout, a 5xx, or an answer too large or
 *   not JSON.
 * - `invalid_metadata`: the discovery document is not acceptable (wrong
 *   issuer, a missing endpoint, no `code` flow, no `S256`, no asymmetric
 *   algorithm, an endpoint that is not `https:`).
 * - `token_refused`: the token endpoint refused the code or the client.
 * - `token_invalid`: the ID token failed validation.
 */
export type OidcErrorKind = 'unavailable' | 'invalid_metadata' | 'token_refused' | 'token_invalid';

/** Failure of a call to a provider; its message never quotes a secret, a code or a token. */
export class OidcError extends Error {
  /**
   * Builds the error.
   *
   * @param kind - What went wrong.
   * @param message - Why, free of secrets.
   */
  constructor(
    readonly kind: OidcErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'OidcError';
  }
}

/** What the server uses of a provider's discovery document. */
export interface OidcMetadata {
  /** The issuer, exactly as the document announces it (the ID token's `iss`). */
  issuer: string;
  /** Where the browser is sent to sign in. */
  authorizationEndpoint: string;
  /** Where the server exchanges the code. */
  tokenEndpoint: string;
  /** The provider's public keys. */
  jwksUri: string;
  /** The userinfo endpoint, when the provider has one. */
  userinfoEndpoint: string | null;
  /** ID token algorithms accepted: the provider's, asymmetric only. */
  idTokenAlgorithms: JWSAlgorithm[];
  /** How the client authenticates at the token endpoint. */
  tokenEndpointAuthMethod: 'client_secret_basic' | 'client_secret_post';
  /** Whether the provider adds `iss` to its callbacks (RFC 9207). */
  issuerInCallback: boolean;
}

/** A provider's client, as the server registered it there. */
export interface OidcClientCredentials {
  /** The client id: the ID token's audience. */
  clientId: string;
  /** The client secret. Secret. */
  clientSecret: string;
}

/** The claims the server reads from a validated ID token (and the userinfo endpoint). */
export interface OidcIdentity {
  /** The subject: the identity's stable id at the provider. */
  subject: string;
  /** The email address, lower-cased, or null when the provider gave none. */
  email: string | null;
  /** Whether the provider vouches for the email address. */
  emailVerified: boolean;
}

/** The discovery document, as far as the server reads it. */
const DiscoverySchema = z.object({
  issuer: z.string().min(1),
  authorization_endpoint: z.string().min(1),
  token_endpoint: z.string().min(1),
  jwks_uri: z.string().min(1),
  userinfo_endpoint: z.string().min(1).optional(),
  response_types_supported: z.array(z.string()),
  code_challenge_methods_supported: z.array(z.string()).optional(),
  id_token_signing_alg_values_supported: z.array(z.string()).optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
});

/** What the token endpoint answers. */
const TokenAnswerSchema = z.object({
  id_token: z
    .string()
    .min(1)
    .max(64 * 1024),
  access_token: z
    .string()
    .min(1)
    .max(64 * 1024)
    .optional(),
  token_type: z.string().optional(),
});

/**
 * Shape of the OAuth error codes the messages quote (`invalid_grant`…):
 * anything else a provider answers is left out, so no echoed request value
 * reaches a log.
 */
const OAUTH_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/** A token endpoint error (RFC 6749, section 5.2). */
const TokenErrorSchema = z.object({
  error: z.string().max(200),
  error_description: z.string().optional(),
});

/** A key set, as far as it is checked before `jose` reads it. */
const KeySetSchema = z.object({ keys: z.array(z.record(z.string(), z.unknown())).max(100) });

/** Options of {@link OidcClient} (test seams). */
export interface OidcClientOptions {
  /** Clock, milliseconds since the epoch (ID token times, cache ages). */
  now?: () => number;
  /** Time limit of one call, in milliseconds. */
  timeoutMs?: number;
}

/**
 * Returns the SHA-256 of a value, the form in which `state`, `nonce` and the
 * browser binding are stored.
 *
 * @param value - The value.
 * @returns Its digest.
 */
export function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Tells whether a provider's claim says "true" (a boolean, or the string
 * some providers send).
 *
 * @param value - The claim.
 * @returns True for `true` or `"true"`.
 */
function claimIsTrue(value: unknown): boolean {
  return value === true || value === 'true';
}

/**
 * Reads the email address of a set of claims and whether it is verified.
 *
 * @remarks
 * `email_verified` is the standard claim. Microsoft Entra ID does not issue
 * it; it issues `xms_edov` ("email domain owner verified") when the
 * application asks for it as an optional claim, which says the same about
 * the address (docs/sso.md, "Microsoft Entra ID").
 *
 * @param claims - ID token or userinfo claims.
 * @returns The email (lower-cased, or null) and whether it is verified.
 */
export function emailOf(claims: Record<string, unknown>): {
  email: string | null;
  verified: boolean;
} {
  const parsed = z.email().max(320).safeParse(claims.email);
  if (!parsed.success) return { email: null, verified: false };
  return {
    email: parsed.data.toLowerCase(),
    verified: claimIsTrue(claims.email_verified) || claimIsTrue(claims.xms_edov),
  };
}

/** Google's issuer. */
export const GOOGLE_ISSUER = 'https://accounts.google.com';

/**
 * Which verified email addresses a provider may vouch for, to link an
 * existing account or create one.
 *
 * @remarks
 * `provider`: every address it says is verified (an organization's own
 * directory: Entra ID with `xms_edov`, Okta, Keycloak). `google`: only the
 * addresses Google is authoritative for, by Google's own rules (Google
 * Identity, "Verify the Google ID token"): a `gmail.com` address, or any
 * address of a Google Workspace account, which carries the `hd` claim. A
 * third-party address on a consumer Google account is verified once, when
 * it is added, and its mailbox may have changed hands since.
 */
export type EmailAuthority = 'provider' | 'google';

/**
 * Picks the email rule of a provider from its issuer.
 *
 * @param issuer - The issuer its discovery document announces.
 * @returns `google` for Google's issuer, `provider` otherwise.
 */
export function emailAuthorityOf(issuer: string): EmailAuthority {
  return issuer.replace(/\/+$/, '') === GOOGLE_ISSUER ? 'google' : 'provider';
}

/**
 * Tells whether a provider is authoritative for a verified address, so it
 * may link an existing account or create one.
 *
 * @param rule - The provider's rule.
 * @param email - The verified address, lower-cased.
 * @param claims - The validated ID token's claims (`hd` is read from there
 *   only, never from userinfo).
 * @returns True when the address may be trusted to find or create an account.
 */
export function isAuthoritativeEmail(
  rule: EmailAuthority,
  email: string,
  claims: Record<string, unknown>,
): boolean {
  if (rule === 'provider') return true;
  if (email.endsWith('@gmail.com')) return true;
  return typeof claims.hd === 'string' && claims.hd.length > 0;
}

/**
 * Checks that an address of a discovery document may be called.
 *
 * @param field - Its name in the document.
 * @param value - The address.
 * @returns The address.
 * @throws OidcError `invalid_metadata` when it is not acceptable.
 */
function endpoint(field: string, value: string): string {
  const url = URL.parse(value);
  if (url === null || !isAllowedSsoUrl(url)) {
    throw new OidcError(
      'invalid_metadata',
      `The discovery document's ${field} must be an https:// URL (http:// only on localhost)`,
    );
  }
  return url.href;
}

/**
 * Describes a failed `fetch` without quoting the request.
 *
 * @param error - What `fetch` threw.
 * @returns A short reason.
 */
function fetchFailure(error: unknown): string {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 'no answer in time';
  }
  const cause = error instanceof Error ? (error.cause ?? error) : error;
  const code =
    cause !== null && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string'
      ? cause.code
      : null;
  return code === null ? 'network failure' : `network failure (${code})`;
}

/**
 * The relying party: discovery, authorization URL, code exchange, ID token
 * validation and userinfo.
 *
 * @remarks
 * Stateless apart from its caches (discovery documents and key sets, 15
 * minutes), which every server instance keeps for itself.
 */
export class OidcClient {
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly metadataCache = new Map<string, { value: OidcMetadata; at: number }>();
  private readonly keySetCache = new Map<string, { value: JSONWebKeySet; at: number }>();

  /**
   * Builds a client.
   *
   * @param options - Clock and time limit.
   */
  constructor(options: OidcClientOptions = {}) {
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? OIDC_TIMEOUT_MS;
  }

  /**
   * Reads and checks an issuer's discovery document.
   *
   * @param issuer - The issuer URL (normalized, without a trailing slash).
   * @param options - `fresh`: ignore the cache (an admin saving a provider).
   * @returns What the server uses of it.
   * @throws OidcError `unavailable` or `invalid_metadata`.
   */
  async discover(issuer: string, options: { fresh?: boolean } = {}): Promise<OidcMetadata> {
    const cached = this.metadataCache.get(issuer);
    if (options.fresh !== true && cached !== undefined && this.now() - cached.at < CACHE_TTL_MS) {
      return cached.value;
    }
    const url = `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    const answer = await this.request('discovery document', url, { method: 'GET' });
    if (answer.status !== 200) {
      throw new OidcError(
        answer.status >= 500 ? 'unavailable' : 'invalid_metadata',
        `The discovery document (${url}) answered HTTP ${String(answer.status)}`,
      );
    }
    const parsed = DiscoverySchema.safeParse(answer.json);
    if (!parsed.success) {
      const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))];
      throw new OidcError(
        'invalid_metadata',
        `The discovery document (${url}) lacks or has invalid fields: ${fields.join(', ')}`,
      );
    }
    const document = parsed.data;
    if (document.issuer.replace(/\/+$/, '') !== issuer.replace(/\/+$/, '')) {
      throw new OidcError(
        'invalid_metadata',
        `The discovery document announces the issuer ${document.issuer}, not ${issuer}: enter that issuer URL`,
      );
    }
    if (!document.response_types_supported.includes('code')) {
      throw new OidcError('invalid_metadata', 'The provider does not offer the code flow');
    }
    const challengeMethods = document.code_challenge_methods_supported;
    if (challengeMethods !== undefined && !challengeMethods.includes('S256')) {
      throw new OidcError('invalid_metadata', 'The provider does not offer PKCE with S256');
    }
    const offered = document.id_token_signing_alg_values_supported ?? ['RS256'];
    const idTokenAlgorithms = ASYMMETRIC_ALGORITHMS.filter((alg) => offered.includes(alg));
    if (idTokenAlgorithms.length === 0) {
      throw new OidcError(
        'invalid_metadata',
        `The provider signs ID tokens only with ${offered.join(', ')}; an asymmetric algorithm (RS256, ES256…) is required`,
      );
    }
    const authMethods = document.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
    let tokenEndpointAuthMethod: OidcMetadata['tokenEndpointAuthMethod'];
    if (authMethods.includes('client_secret_basic'))
      tokenEndpointAuthMethod = 'client_secret_basic';
    else if (authMethods.includes('client_secret_post'))
      tokenEndpointAuthMethod = 'client_secret_post';
    else {
      throw new OidcError(
        'invalid_metadata',
        'The provider accepts neither client_secret_basic nor client_secret_post at its token endpoint',
      );
    }
    const metadata: OidcMetadata = {
      issuer: document.issuer,
      authorizationEndpoint: endpoint('authorization_endpoint', document.authorization_endpoint),
      tokenEndpoint: endpoint('token_endpoint', document.token_endpoint),
      jwksUri: endpoint('jwks_uri', document.jwks_uri),
      userinfoEndpoint:
        document.userinfo_endpoint === undefined
          ? null
          : endpoint('userinfo_endpoint', document.userinfo_endpoint),
      idTokenAlgorithms,
      tokenEndpointAuthMethod,
      issuerInCallback: document.authorization_response_iss_parameter_supported === true,
    };
    this.metadataCache.set(issuer, { value: metadata, at: this.now() });
    return metadata;
  }

  /**
   * Builds the authorization URL the browser is sent to.
   *
   * @param metadata - The provider.
   * @param params - Client id, redirect URI, state, nonce and PKCE challenge.
   * @returns The URL.
   */
  authorizationUrl(
    metadata: OidcMetadata,
    params: {
      clientId: string;
      redirectUri: string;
      state: string;
      nonce: string;
      codeChallenge: string;
    },
  ): string {
    const url = new URL(metadata.authorizationEndpoint);
    const query = url.searchParams;
    query.set('response_type', 'code');
    query.set('client_id', params.clientId);
    query.set('redirect_uri', params.redirectUri);
    query.set('scope', SSO_SCOPES.join(' '));
    query.set('state', params.state);
    query.set('nonce', params.nonce);
    query.set('code_challenge', params.codeChallenge);
    query.set('code_challenge_method', 'S256');
    return url.href;
  }

  /**
   * Exchanges an authorization code for the ID token.
   *
   * @param metadata - The provider.
   * @param client - Client id and secret.
   * @param params - The code, the redirect URI of the authorization request
   *   and the PKCE verifier.
   * @returns The ID token and, when given, the access token (for userinfo).
   * @throws OidcError `token_refused` (the provider refused the code or the
   *   client) or `unavailable`.
   */
  async exchangeCode(
    metadata: OidcMetadata,
    client: OidcClientCredentials,
    params: { code: string; redirectUri: string; verifier: string },
  ): Promise<{ idToken: string; accessToken: string | null }> {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.verifier,
    });
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
    };
    if (metadata.tokenEndpointAuthMethod === 'client_secret_basic') {
      // RFC 6749, section 2.3.1: each part form-encoded before Base64.
      const encode = (text: string): string => new URLSearchParams({ v: text }).toString().slice(2);
      headers.authorization = `Basic ${Buffer.from(
        `${encode(client.clientId)}:${encode(client.clientSecret)}`,
      ).toString('base64')}`;
    } else {
      form.set('client_id', client.clientId);
      form.set('client_secret', client.clientSecret);
    }
    const answer = await this.request('token endpoint', metadata.tokenEndpoint, {
      method: 'POST',
      headers,
      body: form.toString(),
    });
    if (answer.status >= 500) {
      throw new OidcError(
        'unavailable',
        `The token endpoint answered HTTP ${String(answer.status)}`,
      );
    }
    if (answer.status !== 200) {
      const refusal = TokenErrorSchema.safeParse(answer.json);
      throw new OidcError(
        'token_refused',
        !refusal.success
          ? `The token endpoint answered HTTP ${String(answer.status)}`
          : OAUTH_ERROR_CODE.test(refusal.data.error)
            ? `The token endpoint refused the code: ${refusal.data.error}`
            : 'The token endpoint refused the code',
      );
    }
    const parsed = TokenAnswerSchema.safeParse(answer.json);
    if (!parsed.success) {
      throw new OidcError('token_refused', 'The token endpoint answered without an ID token');
    }
    return { idToken: parsed.data.id_token, accessToken: parsed.data.access_token ?? null };
  }

  /**
   * Validates an ID token: signature with the provider's keys (fetched
   * again once when none matches its key id), `iss`, `aud` (and `azp`),
   * `exp`, `iat`, `sub` and `nonce`.
   *
   * @param metadata - The provider.
   * @param idToken - The ID token from the token endpoint.
   * @param expected - The client id (audience) and the SHA-256 of the nonce
   *   the sign-in sent.
   * @returns The validated claims.
   * @throws OidcError `token_invalid` (the message says which check failed)
   *   or `unavailable` (the key set could not be read).
   */
  async verifyIdToken(
    metadata: OidcMetadata,
    idToken: string,
    expected: { clientId: string; nonceHash: Buffer },
  ): Promise<JWTPayload> {
    let payload: JWTPayload;
    try {
      payload = await this.verifyWithKeys(metadata, idToken, expected.clientId, false);
    } catch (error) {
      if (!(error instanceof joseErrors.JWKSNoMatchingKey)) throw describeJoseError(error);
      try {
        // The provider may have rotated its keys since they were cached.
        payload = await this.verifyWithKeys(metadata, idToken, expected.clientId, true);
      } catch (retryError) {
        throw describeJoseError(retryError);
      }
    }
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    const azp = payload.azp;
    if (azp !== undefined && azp !== expected.clientId) {
      throw new OidcError('token_invalid', 'The ID token was issued to another client (azp)');
    }
    if (audiences.length > 1 && azp === undefined) {
      throw new OidcError('token_invalid', 'The ID token has several audiences and no azp');
    }
    if (typeof payload.sub !== 'string' || payload.sub.length === 0 || payload.sub.length > 255) {
      throw new OidcError('token_invalid', 'The ID token has no valid subject');
    }
    const nonce = payload.nonce;
    const nonceHash = typeof nonce === 'string' ? sha256(nonce) : null;
    if (nonceHash === null || !timingSafeEqual(nonceHash, expected.nonceHash)) {
      throw new OidcError('token_invalid', 'The ID token does not carry the nonce of this sign-in');
    }
    return payload;
  }

  /**
   * Reads the userinfo endpoint, for the claims an ID token left out.
   *
   * @param metadata - The provider.
   * @param accessToken - The access token of the same exchange.
   * @param subject - The ID token's subject; the answer must be about it.
   * @returns The claims, or null when the provider has no such endpoint or
   *   answers something unusable (a signed answer included).
   * @throws OidcError `unavailable` when the provider does not answer.
   */
  async userinfo(
    metadata: OidcMetadata,
    accessToken: string,
    subject: string,
  ): Promise<Record<string, unknown> | null> {
    if (metadata.userinfoEndpoint === null) return null;
    const answer = await this.request('userinfo endpoint', metadata.userinfoEndpoint, {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (answer.status >= 500) {
      throw new OidcError(
        'unavailable',
        `The userinfo endpoint answered HTTP ${String(answer.status)}`,
      );
    }
    const claims = answer.json;
    if (answer.status !== 200 || claims === null || typeof claims !== 'object') return null;
    const record = claims as Record<string, unknown>;
    // OpenID Connect Core 1.0, section 5.3.2: the sub must be the ID token's.
    return record.sub === subject ? record : null;
  }

  /**
   * Validates an ID token against the provider's keys.
   *
   * @param metadata - The provider.
   * @param idToken - The token.
   * @param clientId - The audience.
   * @param fresh - Fetch the key set again instead of using the cache.
   * @returns The claims.
   * @throws The `jose` error of a failed check, or OidcError `unavailable`.
   */
  private async verifyWithKeys(
    metadata: OidcMetadata,
    idToken: string,
    clientId: string,
    fresh: boolean,
  ): Promise<JWTPayload> {
    const keys = createLocalJWKSet(await this.keySet(metadata.jwksUri, fresh));
    const { payload } = await jwtVerify(idToken, keys, {
      issuer: metadata.issuer,
      audience: clientId,
      algorithms: metadata.idTokenAlgorithms,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      requiredClaims: ['exp', 'iat', 'sub'],
      currentDate: new Date(this.now()),
    });
    return payload;
  }

  /**
   * Returns a provider's key set.
   *
   * @param jwksUri - Its address.
   * @param fresh - Ignore the cache.
   * @returns The key set.
   * @throws OidcError `unavailable` when it cannot be read.
   */
  private async keySet(jwksUri: string, fresh: boolean): Promise<JSONWebKeySet> {
    const cached = this.keySetCache.get(jwksUri);
    if (!fresh && cached !== undefined && this.now() - cached.at < CACHE_TTL_MS) {
      return cached.value;
    }
    const answer = await this.request('key set', jwksUri, { method: 'GET' });
    const parsed = KeySetSchema.safeParse(answer.json);
    if (answer.status !== 200 || !parsed.success) {
      throw new OidcError(
        'unavailable',
        `The key set (${jwksUri}) answered HTTP ${String(answer.status)}${parsed.success ? '' : ' without keys'}`,
      );
    }
    const value: JSONWebKeySet = parsed.data;
    this.keySetCache.set(jwksUri, { value, at: this.now() });
    return value;
  }

  /**
   * Calls a provider: no redirect, a time limit, at most
   * {@link MAX_ANSWER_BYTES} read, and the answer parsed as JSON.
   *
   * @param what - What is called, for messages.
   * @param url - Where.
   * @param init - Method, headers, body.
   * @returns The status and the JSON (null when the body is not JSON).
   * @throws OidcError `unavailable` without an answer, or for one too large.
   */
  private async request(
    what: string,
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; json: unknown }> {
    let response: Response;
    const signal = AbortSignal.timeout(this.timeoutMs);
    try {
      response = await fetch(url, {
        ...init,
        headers: { accept: 'application/json', ...init.headers },
        redirect: 'error',
        signal,
      });
    } catch (error) {
      throw new OidcError(
        'unavailable',
        `The ${what} could not be reached: ${fetchFailure(error)}`,
      );
    }
    let text: string;
    try {
      text = await readLimited(response, MAX_ANSWER_BYTES);
    } catch (error) {
      throw new OidcError(
        'unavailable',
        error instanceof OidcError
          ? `The ${what} ${error.message}`
          : `The ${what} stopped answering`,
      );
    }
    return { status: response.status, json: parseJson(text) };
  }
}

/**
 * Reads a response body up to a size.
 *
 * @param response - The response.
 * @param limit - Most bytes read.
 * @returns The body as UTF-8.
 * @throws OidcError when the body is larger.
 */
async function readLimited(response: Response, limit: number): Promise<string> {
  if (response.body === null) return '';
  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new OidcError('unavailable', `answered more than ${String(limit)} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Parses a JSON text.
 *
 * @param text - The text.
 * @returns The value, or null when the text is not JSON.
 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * Turns a failed `jose` check into an {@link OidcError} saying which.
 *
 * @param error - What `jwtVerify` threw.
 * @returns The error to throw.
 */
function describeJoseError(error: unknown): Error {
  if (error instanceof OidcError) return error;
  if (error instanceof joseErrors.JWTExpired) {
    return new OidcError('token_invalid', 'The ID token has expired');
  }
  if (error instanceof joseErrors.JWTClaimValidationFailed) {
    const claim =
      error.claim === 'aud' ? 'audience' : error.claim === 'iss' ? 'issuer' : error.claim;
    return new OidcError('token_invalid', `The ID token's ${claim} is not valid (${error.reason})`);
  }
  if (error instanceof joseErrors.JWSSignatureVerificationFailed) {
    return new OidcError('token_invalid', 'The ID token signature does not verify');
  }
  if (error instanceof joseErrors.JWKSNoMatchingKey) {
    return new OidcError('token_invalid', 'No key of the provider matches the ID token');
  }
  if (error instanceof joseErrors.JOSEAlgNotAllowed) {
    return new OidcError('token_invalid', 'The ID token is signed with an algorithm not accepted');
  }
  if (error instanceof joseErrors.JOSEError) {
    return new OidcError('token_invalid', `The ID token is not valid (${error.code})`);
  }
  return error instanceof Error ? error : new Error(String(error));
}
