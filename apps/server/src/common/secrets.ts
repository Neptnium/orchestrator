import { SECRET_ENV_NAMES, SecretRedactor, type SessionEventType } from '@app/protocol';
import type { AppConfig } from '../config/config.js';
import { privateKeySecretParts } from '../github/github-app-key.js';

/**
 * How long a short-lived secret stays redacted after it expired.
 *
 * @remarks
 * An expired token is useless, but a runner that was disconnected can deliver
 * an event that quotes it hours later, and clocks differ. One day covers
 * both and keeps the registry bounded.
 */
export const EXPIRED_SECRET_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * The server's secret registry: a {@link SecretRedactor} that can also hold
 * secrets for a limited time.
 *
 * @remarks
 * It offers what {@link SecretRedactor} offers. Configuration secrets are
 * registered with {@link ServerSecrets.add} and stay for the life of the
 * process. Short-lived ones (repository tokens
 * issued by the git host) are registered with
 * {@link ServerSecrets.addExpiring}: a long-running server issues thousands
 * of them and every registered value costs a search in every log line and
 * stored event, so they are dropped once they can no longer matter.
 */
export class ServerSecrets {
  private readonly permanent = new Set<string>();
  private readonly expiring = new Map<string, number>();
  private redactor = new SecretRedactor();
  private nextDrop = Number.POSITIVE_INFINITY;

  /**
   * Creates an empty registry.
   *
   * @param now - Clock, milliseconds since the epoch (tests replace it).
   */
  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Registers a secret for the life of the process. Empty or short values
   * are ignored, see {@link SecretRedactor.add}.
   *
   * @param value - The secret.
   */
  add(value: string | null | undefined): void {
    if (value === null || value === undefined) return;
    this.permanent.add(value);
    this.redactor.add(value);
  }

  /**
   * Registers, for the life of the process, the values of the known secret
   * variables of an environment, see {@link SecretRedactor.addFromEnv}.
   *
   * @param env - Environment, usually `process.env`.
   */
  addFromEnv(env: Record<string, string | undefined>): void {
    for (const name of SECRET_ENV_NAMES) this.add(env[name]);
  }

  /**
   * Registers a secret that expires. It stays redacted until
   * {@link EXPIRED_SECRET_RETENTION_MS} after its expiry.
   *
   * @param value - The secret.
   * @param expiresAt - When the secret stops being usable.
   */
  addExpiring(value: string, expiresAt: Date): void {
    const dropAt = Math.max(
      expiresAt.getTime() + EXPIRED_SECRET_RETENTION_MS,
      this.expiring.get(value) ?? 0,
    );
    this.expiring.set(value, dropAt);
    this.nextDrop = Math.min(this.nextDrop, dropAt);
    this.redactor.add(value);
  }

  /**
   * Replaces every registered secret in a string.
   *
   * @param text - Text.
   * @returns The text with each secret replaced by `[redacted]`.
   */
  redact(text: string): string {
    return this.current().redact(text);
  }

  /**
   * Like {@link ServerSecrets.redact}, for text whose end may not have arrived
   * yet, see {@link SecretRedactor.redactPartialTail}.
   *
   * @param text - Text that may end in the middle of a secret.
   * @returns The text with whole secrets and a partial trailing one replaced.
   */
  redactPartialTail(text: string): string {
    return this.current().redactPartialTail(text);
  }

  /**
   * Returns a copy of a JSON-like value with every string redacted, property
   * names included, see {@link SecretRedactor.redactDeep}.
   *
   * @param value - Value (objects, arrays, strings, numbers, booleans, null).
   * @returns The redacted copy; the input is not modified.
   */
  redactDeep<T>(value: T): T {
    return this.current().redactDeep(value);
  }

  /**
   * Returns a copy of an event payload without the registered secrets, see
   * {@link SecretRedactor.redactEventPayload}.
   *
   * @param type - Event type, which selects the payload schema.
   * @param payload - A payload valid for `type`; not modified.
   * @returns The redacted copy, still valid for `type`.
   */
  redactEventPayload<P>(type: SessionEventType, payload: P): P {
    return this.current().redactEventPayload(type, payload);
  }

  /**
   * Returns the redactor holding the values that are still registered,
   * rebuilding it when an expiring one is due to be dropped.
   *
   * @returns The current redactor.
   */
  private current(): SecretRedactor {
    const now = this.now();
    if (now < this.nextDrop) return this.redactor;
    const redactor = new SecretRedactor();
    for (const value of this.permanent) redactor.add(value);
    this.nextDrop = Number.POSITIVE_INFINITY;
    for (const [value, dropAt] of this.expiring) {
      if (dropAt <= now) {
        this.expiring.delete(value);
        continue;
      }
      redactor.add(value);
      this.nextDrop = Math.min(this.nextDrop, dropAt);
    }
    this.redactor = redactor;
    return redactor;
  }
}

/**
 * The server's process-wide secret registry (F07).
 *
 * @remarks
 * Filled at start with the secrets the server holds (agent credentials, the
 * admin password, the database password, the git host's private key and
 * webhook secret), then with every repository token the git host issues, and
 * applied to every log line (`JsonLogger`) and to every event received from
 * a runner before it is stored (`EventLogService`).
 */
export const secrets = new ServerSecrets();

/**
 * Registers the secret values of a configuration.
 *
 * @param config - Server configuration.
 */
export function registerConfigSecrets(config: AppConfig): void {
  secrets.add(config.agentCredentials.claudeCodeOauthToken);
  secrets.add(config.admin?.password);
  for (const key of config.environmentKeys.texts) secrets.add(key);
  const url = URL.parse(config.databaseUrl);
  if (url !== null && url.password !== '') secrets.add(decodeURIComponent(url.password));
  if (config.gitHost.provider === 'github') {
    secrets.add(config.gitHost.github.webhookSecret);
    for (const part of privateKeySecretParts(config.gitHost.github.privateKey)) secrets.add(part);
  }
}
