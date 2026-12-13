/*
 * In-process fake of an OpenID Connect provider, for tests: discovery,
 * the key set, the authorization endpoint (as a method: it is the
 * browser's), the token endpoint and userinfo, with the rules of OpenID
 * Connect Core 1.0 and RFC 7636 as a real provider applies them.
 *
 * - `/authorize` ({@link FakeOidcProvider.authorize}) checks the request like
 *   a provider (client, redirect URI, `code` flow, `openid` scope, state,
 *   nonce, PKCE `S256`) and answers the callback URL, signed in as
 *   {@link FakeOidcProvider.signedInAs}.
 * - `/token` checks the client (`client_secret_basic` or
 *   `client_secret_post`), the code (once only), the redirect URI and the
 *   PKCE verifier, and answers an ID token signed with RS256 by the current
 *   key, and an access token for `/userinfo`.
 * - Key rotation ({@link FakeOidcProvider.rotateKey}), and one-shot tweaks of
 *   the next ID token ({@link FakeOidcProvider.nextIdToken}: audience,
 *   issuer, expiry, nonce, a key the key set does not publish, claims).
 * - Counters of the requests per endpoint, and switches for the discovery
 *   document.
 *
 * Self-contained on purpose, like `fake-gitlab.ts`: only `node:` imports and
 * no TypeScript syntax that needs compiling. It shares no code with the
 * client it tests: its JWTs are signed with `node:crypto`, not `jose`.
 */
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** A user of the fake provider. */
export interface FakeOidcUser {
  /** The subject (`sub`). */
  sub: string;
  /** The email address; absent: no `email` claim at all. */
  email?: string;
  /** `email_verified`; absent: no such claim. */
  emailVerified?: boolean;
  /** Claims added to the ID token and userinfo (`xms_edov`…). */
  extraClaims?: Record<string, unknown>;
}

/** A client registered at the fake provider. */
export interface FakeOidcClient {
  clientId: string;
  clientSecret: string;
  redirectUris: string[];
}

/** One-shot changes to the next ID token the token endpoint signs. */
export interface IdTokenTweaks {
  aud?: string | string[];
  azp?: string;
  iss?: string;
  /** `exp`, in seconds from now (negative: already expired). */
  expiresIn?: number;
  /** `iat`, in seconds from now. */
  issuedAt?: number;
  /** The nonce to put instead of the authorization request's. */
  nonce?: string;
  /** Sign with a key the key set does not publish, under the current key's id. */
  rogueKey?: boolean;
  /** Leave the email claims out of the ID token (userinfo keeps them). */
  omitEmail?: boolean;
  /** Claims to set (or, with `undefined`, remove) after the others. */
  claims?: Record<string, unknown>;
}

/** A signing key. */
interface SigningKey {
  kid: string;
  privateKey: KeyObject;
  jwk: Record<string, unknown>;
}

/** An authorization code. */
interface IssuedCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  nonce: string;
  sub: string;
  used: boolean;
}

/** Options of {@link FakeOidcProvider.start}. */
export interface FakeOidcOptions {
  /** Path of the issuer (`/realms/acme`, like Keycloak); none by default. */
  path?: string;
}

/**
 * Encodes bytes or a JSON value in base64url.
 *
 * @param value - The value.
 * @returns base64url text.
 */
function b64url(value: Buffer | Record<string, unknown>): string {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  return bytes.toString('base64url');
}

/**
 * Creates an RSA signing key with a random key id.
 *
 * @returns The key and its public JWK.
 */
function newKey(): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomBytes(8).toString('hex');
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  return { kid, privateKey, jwk };
}

/**
 * Reads a request body.
 *
 * @param request - The request.
 * @returns The body as text.
 */
async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Answers JSON.
 *
 * @param response - The response.
 * @param status - HTTP status.
 * @param body - The value.
 */
function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

/** The fake provider. */
export class FakeOidcProvider {
  /** The issuer, `http://127.0.0.1:<port><path>`. */
  issuer = '';
  /** Registered clients by id. */
  readonly clients = new Map<string, FakeOidcClient>();
  /** Users by subject. */
  readonly users = new Map<string, FakeOidcUser>();
  /** The subject of the user who approves the next authorization. */
  signedInAs: string | null = null;
  /** Changes to the next ID token only. */
  nextIdToken: IdTokenTweaks | null = null;
  /** Keys merged into the discovery document (`undefined` removes one). */
  discoveryOverrides: Record<string, unknown> = {};
  /** Answer the discovery document with this status instead. */
  discoveryStatus: number | null = null;
  /** Requests per endpoint. */
  readonly requests = { discovery: 0, jwks: 0, token: 0, userinfo: 0 };
  /** The nonce of each authorization request, oldest first. */
  readonly nonces: string[] = [];
  /** The PKCE verifier of the last code exchange. */
  lastCodeVerifier: string | null = null;
  /** Runs before the token endpoint answers (a test's moment to change the world). */
  beforeToken: (() => Promise<void>) | null = null;

  private server: Server | null = null;
  private path = '';
  private keys: SigningKey[] = [newKey()];
  private readonly rogue: SigningKey = newKey();
  private readonly codes = new Map<string, IssuedCode>();
  private readonly accessTokens = new Map<string, string>();

  /**
   * Starts a fake provider on a random loopback port.
   *
   * @param options - The issuer's path.
   * @returns The running provider.
   */
  static async start(options: FakeOidcOptions = {}): Promise<FakeOidcProvider> {
    const fake = new FakeOidcProvider();
    fake.path = options.path ?? '';
    const server = createServer((request, response) => {
      fake.handle(request, response).catch((error: unknown) => {
        json(response, 500, { error: 'server_error', error_description: String(error) });
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    fake.server = server;
    fake.issuer = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}${fake.path}`;
    return fake;
  }

  /** Stops the server. */
  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }

  /**
   * Registers a client.
   *
   * @param client - Id, secret and redirect URIs.
   */
  addClient(client: FakeOidcClient): void {
    this.clients.set(client.clientId, client);
  }

  /**
   * Adds (or replaces) a user and signs them in.
   *
   * @param user - The user.
   */
  signIn(user: FakeOidcUser): void {
    this.users.set(user.sub, user);
    this.signedInAs = user.sub;
  }

  /**
   * Rotates the signing key: tokens are signed with a new key from now on.
   *
   * @param options - `keepOld`: keep publishing the previous keys (default true).
   */
  rotateKey(options: { keepOld?: boolean } = {}): void {
    const key = newKey();
    this.keys = options.keepOld === false ? [key] : [...this.keys, key];
  }

  /** The discovery document, with the overrides applied. */
  get discovery(): Record<string, unknown> {
    const document: Record<string, unknown> = {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/authorize`,
      token_endpoint: `${this.issuer}/token`,
      jwks_uri: `${this.issuer}/jwks`,
      userinfo_endpoint: `${this.issuer}/userinfo`,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      scopes_supported: ['openid', 'email', 'profile'],
    };
    for (const [key, value] of Object.entries(this.discoveryOverrides)) {
      if (value === undefined) Reflect.deleteProperty(document, key);
      else document[key] = value;
    }
    return document;
  }

  /**
   * The browser at the authorization endpoint: checks the request like a
   * provider and answers where it sends the browser back.
   *
   * @param authorizationUrl - The URL the server built.
   * @param options - `error`: refuse with this error code instead (the
   *   user denied, `access_denied`).
   * @returns The callback URL, with the code and state (and `iss` when the
   *   discovery document announces it).
   * @throws Error when the request breaks a rule (a test failure).
   */
  authorize(authorizationUrl: string, options: { error?: string } = {}): string {
    const url = new URL(authorizationUrl);
    if (`${url.origin}${url.pathname}` !== this.discovery.authorization_endpoint) {
      throw new Error(`Not this provider's authorization endpoint: ${url.href}`);
    }
    const query = url.searchParams;
    const client = this.clients.get(query.get('client_id') ?? '');
    if (client === undefined) throw new Error('Unknown client_id');
    const redirectUri = query.get('redirect_uri') ?? '';
    if (!client.redirectUris.includes(redirectUri)) {
      throw new Error(`redirect_uri not registered: ${redirectUri}`);
    }
    if (query.get('response_type') !== 'code') throw new Error('response_type must be code');
    if (!(query.get('scope') ?? '').split(' ').includes('openid')) {
      throw new Error('scope must include openid');
    }
    const state = query.get('state') ?? '';
    const nonce = query.get('nonce') ?? '';
    const challenge = query.get('code_challenge') ?? '';
    if (state === '' || nonce === '') throw new Error('state and nonce are required');
    if (query.get('code_challenge_method') !== 'S256' || challenge === '') {
      throw new Error('PKCE with S256 is required');
    }
    this.nonces.push(nonce);
    const back = new URL(redirectUri);
    back.searchParams.set('state', state);
    if (this.discovery.authorization_response_iss_parameter_supported === true) {
      back.searchParams.set('iss', this.issuer);
    }
    if (options.error !== undefined) {
      back.searchParams.set('error', options.error);
      return back.href;
    }
    const sub = this.signedInAs;
    if (sub === null) throw new Error('Nobody is signed in at the fake provider');
    const code = randomBytes(24).toString('base64url');
    this.codes.set(code, {
      clientId: client.clientId,
      redirectUri,
      challenge,
      nonce,
      sub,
      used: false,
    });
    back.searchParams.set('code', code);
    return back.href;
  }

  /**
   * Routes a request.
   *
   * @param request - The request.
   * @param response - The response.
   */
  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://fake');
    const path = url.pathname.startsWith(this.path) ? url.pathname.slice(this.path.length) : '';
    if (request.method === 'GET' && path === '/.well-known/openid-configuration') {
      this.requests.discovery++;
      if (this.discoveryStatus !== null) {
        json(response, this.discoveryStatus, { error: 'unavailable' });
        return;
      }
      json(response, 200, this.discovery);
      return;
    }
    if (request.method === 'GET' && path === '/jwks') {
      this.requests.jwks++;
      json(response, 200, { keys: this.keys.map((key) => key.jwk) });
      return;
    }
    if (request.method === 'POST' && path === '/token') {
      this.requests.token++;
      const body = await readBody(request);
      await this.beforeToken?.();
      this.token(request, body, response);
      return;
    }
    if (request.method === 'GET' && path === '/userinfo') {
      this.requests.userinfo++;
      const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
      const sub = bearer === undefined ? undefined : this.accessTokens.get(bearer);
      const user = sub === undefined ? undefined : this.users.get(sub);
      if (user === undefined) {
        json(response, 401, { error: 'invalid_token' });
        return;
      }
      json(response, 200, { sub: user.sub, ...this.emailClaims(user), ...user.extraClaims });
      return;
    }
    json(response, 404, { error: 'not_found' });
  }

  /**
   * The token endpoint.
   *
   * @param request - The request (for its Authorization header).
   * @param body - Its form body.
   * @param response - The response.
   */
  private token(request: IncomingMessage, body: string, response: ServerResponse): void {
    const form = new URLSearchParams(body);
    let clientId: string | null = null;
    let secret: string | null = null;
    const basic = /^Basic (.+)$/.exec(request.headers.authorization ?? '')?.[1];
    const methods = this.discovery.token_endpoint_auth_methods_supported as string[];
    if (basic !== undefined && methods.includes('client_secret_basic')) {
      const [id = '', pass = ''] = Buffer.from(basic, 'base64').toString('utf8').split(':');
      clientId = decodeURIComponent(id.replaceAll('+', ' '));
      secret = decodeURIComponent(pass.replaceAll('+', ' '));
    } else if (form.has('client_secret') && methods.includes('client_secret_post')) {
      clientId = form.get('client_id');
      secret = form.get('client_secret');
    }
    const client = this.clients.get(clientId ?? '');
    if (client === undefined || client.clientSecret !== secret) {
      json(response, 401, { error: 'invalid_client' });
      return;
    }
    if (form.get('grant_type') !== 'authorization_code') {
      json(response, 400, { error: 'unsupported_grant_type' });
      return;
    }
    const issued = this.codes.get(form.get('code') ?? '');
    if (
      issued === undefined ||
      issued.used ||
      issued.clientId !== client.clientId ||
      issued.redirectUri !== form.get('redirect_uri')
    ) {
      json(response, 400, { error: 'invalid_grant' });
      return;
    }
    issued.used = true;
    const verifier = form.get('code_verifier') ?? '';
    this.lastCodeVerifier = verifier;
    if (createHash('sha256').update(verifier).digest('base64url') !== issued.challenge) {
      json(response, 400, {
        error: 'invalid_grant',
        error_description: 'PKCE verification failed',
      });
      return;
    }
    const user = this.users.get(issued.sub);
    if (user === undefined) {
      json(response, 400, { error: 'invalid_grant' });
      return;
    }
    const accessToken = randomBytes(24).toString('base64url');
    this.accessTokens.set(accessToken, user.sub);
    json(response, 200, {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 300,
      id_token: this.idToken(client, user, issued.nonce),
    });
  }

  /**
   * Signs an ID token, with the one-shot tweaks.
   *
   * @param client - The client (audience).
   * @param user - The user.
   * @param nonce - The authorization request's nonce.
   * @returns The compact JWS.
   */
  private idToken(client: FakeOidcClient, user: FakeOidcUser, nonce: string): string {
    const tweaks = this.nextIdToken ?? {};
    this.nextIdToken = null;
    const now = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = {
      iss: tweaks.iss ?? this.issuer,
      sub: user.sub,
      aud: tweaks.aud ?? client.clientId,
      exp: now + (tweaks.expiresIn ?? 300),
      iat: now + (tweaks.issuedAt ?? 0),
      nonce: tweaks.nonce ?? nonce,
      name: `User ${user.sub}`,
      ...(tweaks.omitEmail === true ? {} : this.emailClaims(user)),
      ...user.extraClaims,
    };
    if (tweaks.azp !== undefined) claims.azp = tweaks.azp;
    for (const [key, value] of Object.entries(tweaks.claims ?? {})) {
      if (value === undefined) Reflect.deleteProperty(claims, key);
      else claims[key] = value;
    }
    const current = this.keys[this.keys.length - 1] as SigningKey;
    const signer = tweaks.rogueKey === true ? this.rogue : current;
    const header = { alg: 'RS256', typ: 'JWT', kid: current.kid };
    const input = `${b64url(header)}.${b64url(claims)}`;
    const signature = sign('sha256', Buffer.from(input), signer.privateKey);
    return `${input}.${b64url(signature)}`;
  }

  /**
   * The email claims of a user.
   *
   * @param user - The user.
   * @returns `email` and `email_verified`, each only when the user has it.
   */
  private emailClaims(user: FakeOidcUser): Record<string, unknown> {
    return {
      ...(user.email === undefined ? {} : { email: user.email }),
      ...(user.emailVerified === undefined ? {} : { email_verified: user.emailVerified }),
    };
  }
}
