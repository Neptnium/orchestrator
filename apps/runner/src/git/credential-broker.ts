import { createHash, randomUUID } from 'node:crypto';
import {
  canReuseGitCredential,
  GIT_CREDENTIAL_TIMEOUT_MS,
  GitCredentialErrorSchema,
  GitCredentialResponseSchema,
  isGitCredentialUsable,
  MIN_SECRET_LENGTH,
  mustEvictGitCredential,
  RepoUrlSchema,
  runnerGitCredentialPath,
  sameRepository,
  type GitCredentialError,
  type GitCredentialErrorCode,
  type GitCredentialOperation,
  type HeldGitCredential,
} from '@app/protocol';
import { errorMessage, type Logger } from '../log.js';

/*
 * The runner's side of git's credential helper protocol: git asks the
 * helper (`get`), reports a credential the host accepted (`store`) or
 * rejected (`erase`). The runner answers `get` from memory or from the
 * server's git credential route, and keeps every credential in this
 * process's memory only. See docs/protocol.md, "Git credentials".
 */

/** What git asks its credential helper to do. */
export const GIT_CREDENTIAL_ACTIONS = ['get', 'store', 'erase'] as const;

/** One of {@link GIT_CREDENTIAL_ACTIONS}. */
export type GitCredentialAction = (typeof GIT_CREDENTIAL_ACTIONS)[number];

/** Attributes git sends its helper (the ones the runner reads). */
export interface GitCredentialInput {
  /** `https`, `http`, `ssh`… */
  protocol?: string;
  /** Host name, with the port when the URL has one. */
  host?: string;
  /** Repository path (only with `credential.useHttpPath`). */
  path?: string;
  /** Username git already has. */
  username?: string;
  /** Password git used (in `store` and `erase`). */
  password?: string;
}

/** Most lines of helper input the runner reads. */
const MAX_INPUT_LINES = 200;

/**
 * Parses what git writes to its credential helper: `key=value` lines up to
 * an empty line.
 *
 * @param text - The helper's standard input.
 * @returns The attributes the runner reads; unknown keys are ignored.
 */
export function parseGitCredentialInput(text: string): GitCredentialInput {
  const input: GitCredentialInput = {};
  for (const line of text.split('\n').slice(0, MAX_INPUT_LINES)) {
    const clean = line.replace(/\r$/, '');
    if (clean === '') break;
    const equals = clean.indexOf('=');
    if (equals <= 0) continue;
    const key = clean.slice(0, equals);
    const value = clean.slice(equals + 1);
    if (
      key === 'protocol' ||
      key === 'host' ||
      key === 'path' ||
      key === 'username' ||
      key === 'password'
    ) {
      input[key] = value;
    }
  }
  return input;
}

/**
 * Builds the repository URL git asks about, as a credential request's
 * `repoUrl`.
 *
 * @remarks
 * Only `https` with a host and a path: the runner never assumes the
 * session's repository when git gives no path, and never answers for
 * another protocol.
 *
 * @param input - What git sent.
 * @returns `https://<host>/<path>`, or null when it cannot name a repository.
 */
export function credentialRepoUrl(input: GitCredentialInput): string | null {
  if (input.protocol !== 'https' || !input.host || !input.path) return null;
  const repoUrl = `https://${input.host}/${input.path.replace(/^\/+/, '')}`;
  return RepoUrlSchema.safeParse(repoUrl).success ? repoUrl : null;
}

/** A credential the runner holds, with what it was issued for. */
interface HeldCredential extends HeldGitCredential {
  /** Username to present with the token. */
  username: string;
  /** The secret. */
  token: string;
}

/** Everything a {@link GitCredentialBroker} needs. */
export interface GitCredentialBrokerOptions {
  /** Session the credentials are for. */
  sessionId: string;
  /** The session's repository, or null (then git never gets a credential). */
  repoUrl: string | null;
  /** Repository id from the session snapshot, when the checkout has one. */
  repositoryId?: string;
  /** CLI receiving read-only API credentials, if any. */
  cli?: 'github' | 'gitlab';
  /**
   * Operation every request asks: git's helper protocol does not say
   * whether git fetches or pushes, so a session with a branch asks `push`
   * (write access includes read) and any other `fetch`.
   */
  operation: () => GitCredentialOperation;
  /** Base URL of the server's HTTP API, `http(s)://host[:port][/prefix]`. */
  serverUrl: string;
  /** The sandbox's runner token. */
  runnerToken: string;
  /** Registers a value with the process's secret redactor. */
  registerSecret: (value: string) => void;
  /** Logger bound to the session. */
  log: Logger;
  /** HTTP client; the global `fetch` by default (tests). */
  fetch?: typeof fetch;
  /** Clock, in milliseconds since the epoch (tests). */
  now?: () => number;
  /** Deadline of a request to the server; `GIT_CREDENTIAL_TIMEOUT_MS` by default. */
  timeoutMs?: number;
}

/** Most fingerprints of tokens git erased that a broker remembers. */
const MAX_ERASED_TOKENS = 64;

/**
 * Answers git's credential helper for one session.
 *
 * @remarks
 * The rules of docs/protocol.md, "In the runner":
 * - `get`: nothing for another protocol than `https`, a missing path or
 *   another repository than the session's ({@link sameRepository}); else the
 *   credential it holds when {@link canReuseGitCredential} allows it, or a
 *   new one from the server. The token is registered for redaction before
 *   anything else sees it. A credential with less than the minimum validity
 *   left is never handed out.
 * - `erase`: drops the held credential under {@link mustEvictGitCredential}
 *   and asks the next one with `fresh: true`. A token git erased is never
 *   handed to git again, even when the server answers it once more.
 * - `store`: ignored; nothing is written anywhere.
 *
 * Credentials live in this object only: never on disk, in an event, a log
 * line, an environment variable or a command line.
 */
export class GitCredentialBroker {
  private held: HeldCredential | null = null;
  private denial: GitCredentialError['reason'];
  private refusal: GitCredentialErrorCode | undefined;
  /** SHA-256 of tokens git erased, oldest first. */
  private readonly erased: string[] = [];
  /** Operations whose next request must be fresh (after an eviction). */
  private readonly freshNext = new Set<GitCredentialOperation>();
  /** Requests in flight, by operation and repository, shared by concurrent `get`s. */
  private readonly inflight = new Map<string, Promise<HeldCredential | null>>();
  /** Incremented by {@link GitCredentialBroker.clear}: an answer of an older generation is dropped. */
  private generation = 0;
  /** Aborts the requests of the current generation. */
  private cancel = new AbortController();
  private readonly now: () => number;

  /**
   * Creates a broker holding nothing.
   *
   * @param options - Session, server, redaction and test hooks.
   */
  constructor(private readonly options: GitCredentialBrokerOptions) {
    this.now = options.now ?? Date.now;
  }

  /**
   * Safe detail from the credential route for the session's last denied request.
   * @returns The reason, if the server provided one and no newer request succeeded.
   */
  get denialReason(): GitCredentialError['reason'] {
    return this.denial;
  }

  /**
   * The server's code for the session's last refused request (a code only,
   * never the server's text), for the provider CLI's message.
   * @returns The code, if the last request was refused and no newer one succeeded.
   */
  get refusalCode(): GitCredentialErrorCode | undefined {
    return this.refusal;
  }

  /**
   * Answers one call of git's credential helper.
   *
   * @param action - `get`, `store` or `erase`.
   * @param inputText - What git wrote to the helper's standard input.
   * @returns What the helper prints for git: credential lines for a `get`
   *   that has one, else an empty string (git then goes on without it).
   */
  async answer(action: GitCredentialAction, inputText: string): Promise<string> {
    const input = parseGitCredentialInput(inputText);
    switch (action) {
      case 'get':
        return this.get(input);
      case 'erase':
        this.erase(input);
        return '';
      case 'store':
        return '';
    }
  }

  /**
   * Forgets every credential (including on ownership transfer), aborts
   * the requests in flight and drops any answer they still bring, so a
   * credential never reaches git after the session stopped.
   */
  clear(): void {
    this.held = null;
    this.denial = undefined;
    this.refusal = undefined;
    this.inflight.clear();
    this.generation += 1;
    this.cancel.abort();
    this.cancel = new AbortController();
  }

  private async get(input: GitCredentialInput): Promise<string> {
    const repoUrl = credentialRepoUrl(input);
    const own = this.options.repoUrl;
    if (repoUrl === null || own === null || !sameRepository(own, repoUrl)) {
      if (input.host !== undefined) {
        this.options.log.warn('Git asked a credential for another repository; none given', {
          protocol: input.protocol ?? null,
          host: input.host,
        });
      }
      return '';
    }
    const operation = this.options.operation();
    const request = { operation, repoUrl };
    let credential = this.held;
    if (
      credential === null ||
      !canReuseGitCredential(credential, request, this.now()) ||
      this.wasErased(credential.token)
    ) {
      credential = await this.request(operation, repoUrl);
    }
    if (credential === null) return '';
    const expiry = Math.floor(Date.parse(credential.expiresAt) / 1000);
    return (
      `username=${credential.username}\n` +
      `password=${credential.token}\n` +
      `password_expiry_utc=${String(expiry)}\n`
    );
  }

  private erase(input: GitCredentialInput): void {
    const repoUrl = credentialRepoUrl(input);
    if (repoUrl === null) return;
    const token = input.password ?? null;
    if (token !== null && token !== '') {
      this.erased.push(fingerprint(token));
      if (this.erased.length > MAX_ERASED_TOKENS) this.erased.shift();
    }
    const held = this.held;
    if (held !== null && mustEvictGitCredential(held, { repoUrl, token })) {
      this.held = null;
      this.freshNext.add(held.operation);
      this.options.log.info('Git rejected the credential; the next one is asked fresh', {
        operation: held.operation,
      });
    }
  }

  private wasErased(token: string): boolean {
    return this.erased.includes(fingerprint(token));
  }

  /**
   * Asks the server for a credential, sharing a request already in flight
   * for the same operation and repository.
   *
   * @param operation - Operation to ask.
   * @param repoUrl - Repository git asks about.
   * @returns The credential now held, or null when there is none to give.
   */
  private request(
    operation: GitCredentialOperation,
    repoUrl: string,
  ): Promise<HeldCredential | null> {
    const key = `${operation} ${repoUrl.toLowerCase()}`;
    let pending = this.inflight.get(key);
    if (pending === undefined) {
      const request = this.fetchCredential(operation, repoUrl).finally(() => {
        if (this.inflight.get(key) === request) this.inflight.delete(key);
      });
      this.inflight.set(key, request);
      pending = request;
    }
    return pending;
  }

  private async fetchCredential(
    operation: GitCredentialOperation,
    repoUrl: string,
  ): Promise<HeldCredential | null> {
    const { log } = this.options;
    this.denial = undefined;
    this.refusal = undefined;
    const requestId = randomUUID();
    const fresh = this.freshNext.has(operation);
    const generation = this.generation;
    const cancelled = this.cancel.signal;
    const url = `${this.options.serverUrl}${runnerGitCredentialPath(this.options.sessionId)}`;
    let status: number;
    let body: unknown;
    try {
      const response = await (this.options.fetch ?? fetch)(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.options.runnerToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          requestId,
          operation,
          repoUrl,
          fresh,
          repositoryId: this.options.repositoryId,
          cli: this.options.cli,
        }),
        // The bearer token never follows a redirect.
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.any([
          AbortSignal.timeout(this.options.timeoutMs ?? GIT_CREDENTIAL_TIMEOUT_MS),
          cancelled,
        ]),
      });
      status = response.status;
      const text = await response.text();
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = null;
      }
    } catch (error) {
      if (generation === this.generation) {
        log.warn('Git credential request failed', { requestId, error: errorMessage(error) });
      }
      return null;
    }

    if (status !== 200) {
      const parsed = GitCredentialErrorSchema.safeParse(body);
      if (generation === this.generation && parsed.success && parsed.data.requestId === requestId)
        this.denial = parsed.data.reason;
      // An answer without an error body (a server without the route): not configured.
      const code: GitCredentialErrorCode = parsed.success ? parsed.data.code : 'not_configured';
      if (generation === this.generation) this.refusal = code;
      log.warn('Git credential refused', { requestId, operation, status, code, fresh });
      return null;
    }
    // Registered before validation: an invalid answer can still carry a secret.
    const candidate = (body as { token?: unknown } | null)?.token;
    if (typeof candidate === 'string' && candidate.length >= MIN_SECRET_LENGTH) {
      this.options.registerSecret(candidate);
    }
    const parsed = GitCredentialResponseSchema.safeParse(body);
    if (!parsed.success || parsed.data.requestId !== requestId) {
      log.error('Invalid git credential answer', { requestId });
      return null;
    }
    const { username, token, expiresAt } = parsed.data;
    this.options.registerSecret(token);
    if (generation !== this.generation) {
      log.info('Dropping a git credential that arrived after the session stopped', { requestId });
      return null;
    }
    if (this.wasErased(token)) {
      log.warn('The server answered a credential git rejected; none given', { requestId });
      return null;
    }
    if (!isGitCredentialUsable(expiresAt, this.now())) {
      log.warn('The server answered a credential that expires too soon; none given', {
        requestId,
        expiresAt,
      });
      return null;
    }
    this.freshNext.delete(operation);
    this.denial = undefined;
    this.refusal = undefined;
    this.held = { repoUrl, operation, expiresAt, username, token };
    log.info('Git credential received', { requestId, operation, fresh, expiresAt });
    return this.held;
  }
}

/**
 * Returns the fingerprint of a token, so a broker remembers which tokens git
 * erased without keeping them.
 *
 * @param token - The token.
 * @returns Its SHA-256, hexadecimal.
 */
function fingerprint(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
