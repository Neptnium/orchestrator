import { PERSONAL_TOKEN_PREFIX } from '@app/protocol';
import { randomBytes } from 'node:crypto';
import {
  MODEL_GATEWAY_TOKEN_PREFIX,
  REDACTED,
  SECRET_ENV_NAMES,
  SecretRedactor,
  type SessionEventType,
} from '@app/protocol';
import type { AppConfig } from '../config/config.js';
import { privateKeySecretParts } from '../github/github-app-key.js';
import { GITHUB_INSTALLATION_TOKEN_FORMAT } from '../github/github-installation-tokens.js';
import { GITLAB_SECRET_FORMATS } from '../gitlab/gitlab-token-formats.js';
import { RUNNER_TOKEN_PREFIX, SCIM_TOKEN_PREFIX } from './crypto.js';

/**
 * What a kind of credential looks like, for redaction that does not depend
 * on having seen the value.
 *
 * @remarks
 * The registry knows exact values, and it lives in memory: a server that
 * restarts has forgotten every token it issued, while those tokens are
 * still valid and a sandbox can still deliver output that quotes them. A
 * format catches them whoever issued them and whenever. It is for
 * credentials with an unmistakable shape (a fixed prefix); anything else
 * would rewrite ordinary text.
 */
export interface SecretFormat {
  /** Matches a whole credential, anywhere in a text. */
  pattern: RegExp;
  /**
   * Matches, at the very end of a text, the beginning of a credential whose
   * rest has not arrived yet (a file preview cut in the middle).
   */
  partialTail: RegExp;
}

/** Base64url characters, also excluded immediately beside a runner token. */
const RUNNER_TOKEN_CHAR = '[A-Za-z0-9_-]';

/** A delimited prefix and the 43 base64url characters of a 256-bit runner token. */
const RUNNER_TOKEN_FORMAT: SecretFormat = {
  pattern: new RegExp(
    `(?<!${RUNNER_TOKEN_CHAR})${RUNNER_TOKEN_PREFIX}${RUNNER_TOKEN_CHAR}{43}(?!${RUNNER_TOKEN_CHAR})`,
    'g',
  ),
  partialTail: new RegExp(
    `(?<!${RUNNER_TOKEN_CHAR})${RUNNER_TOKEN_PREFIX}${RUNNER_TOKEN_CHAR}{0,42}$`,
  ),
};

/** The prefix and the 43 base64url characters of a model gateway token. */
const MODEL_GATEWAY_TOKEN_FORMAT: SecretFormat = {
  pattern: new RegExp(
    `(?<!${RUNNER_TOKEN_CHAR})${MODEL_GATEWAY_TOKEN_PREFIX}${RUNNER_TOKEN_CHAR}{43}(?!${RUNNER_TOKEN_CHAR})`,
    'g',
  ),
  partialTail: new RegExp(
    `(?<!${RUNNER_TOKEN_CHAR})${MODEL_GATEWAY_TOKEN_PREFIX}${RUNNER_TOKEN_CHAR}{0,42}$`,
  ),
};

/** The prefix and the 43 base64url characters of a personal access token. */
const PERSONAL_TOKEN_FORMAT: SecretFormat = {
  pattern: new RegExp(
    `(?<!${RUNNER_TOKEN_CHAR})${PERSONAL_TOKEN_PREFIX}${RUNNER_TOKEN_CHAR}{43}(?!${RUNNER_TOKEN_CHAR})`,
    'g',
  ),
  partialTail: new RegExp(
    `(?<!${RUNNER_TOKEN_CHAR})${PERSONAL_TOKEN_PREFIX}${RUNNER_TOKEN_CHAR}{0,42}$`,
  ),
};

/** The prefix and the 43 base64url characters of a SCIM token. */
const SCIM_TOKEN_FORMAT: SecretFormat = {
  pattern: new RegExp(
    `(?<!${RUNNER_TOKEN_CHAR})${SCIM_TOKEN_PREFIX}${RUNNER_TOKEN_CHAR}{43}(?!${RUNNER_TOKEN_CHAR})`,
    'g',
  ),
  partialTail: new RegExp(
    `(?<!${RUNNER_TOKEN_CHAR})${SCIM_TOKEN_PREFIX}${RUNNER_TOKEN_CHAR}{0,42}$`,
  ),
};

/**
 * A value that occurs in no text. The protocol's redactor skips its work
 * when it holds no value at all; a registry that has formats and no value
 * yet (a server started without any configured secret) registers this one,
 * so that its formats are still applied.
 */
const NEVER_IN_TEXT = randomBytes(24).toString('hex');

/**
 * A {@link SecretRedactor} that also replaces what matches a
 * {@link SecretFormat}.
 *
 * @remarks
 * Every method of the protocol's redactor (deep values, event payloads by
 * their schema) rewrites text through `redact`, so overriding that one
 * method gives each of them the formats, with the same care for identifiers,
 * enum values, lengths and paths.
 */
class FormatRedactor extends SecretRedactor {
  /**
   * Creates the redactor.
   *
   * @param formats - Formats to replace, with global `pattern`s.
   */
  constructor(private readonly formats: readonly SecretFormat[]) {
    super();
    if (formats.length > 0) this.add(NEVER_IN_TEXT);
  }

  /**
   * Replaces every registered value, then everything a format matches.
   *
   * @param text - Text.
   * @returns The redacted text.
   */
  override redact(text: string): string {
    let result = super.redact(text);
    for (const { pattern } of this.formats) result = result.replace(pattern, REDACTED);
    return result;
  }

  /**
   * Like {@link FormatRedactor.redact}, and also replaces a trailing
   * beginning of a credential, by value or by format.
   *
   * @param text - Text that may end in the middle of a secret.
   * @returns The redacted text.
   */
  override redactPartialTail(text: string): string {
    const result = super.redactPartialTail(text);
    for (const { partialTail } of this.formats) {
      const tail = partialTail.exec(result);
      if (tail !== null && tail[0] !== '') return `${result.slice(0, tail.index)}${REDACTED}`;
    }
    return result;
  }
}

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
 *
 * Values are all a process remembers, and a restart forgets the short-lived
 * ones. So the credentials the server hands out are also known by their
 * shape ({@link ServerSecrets.addFormat}): what looks like one is replaced
 * whether or not this process issued it.
 */
export class ServerSecrets {
  private readonly permanent = new Set<string>();
  private readonly expiring = new Map<string, number>();
  private readonly formats: SecretFormat[] = [];
  private redactor: SecretRedactor = new FormatRedactor([]);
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
   * @param retentionMs - How long to keep redacting it after expiry.
   */
  addExpiring(value: string, expiresAt: Date, retentionMs = EXPIRED_SECRET_RETENTION_MS): void {
    const dropAt = Math.max(expiresAt.getTime() + retentionMs, this.expiring.get(value) ?? 0);
    this.expiring.set(value, dropAt);
    this.nextDrop = Math.min(this.nextDrop, dropAt);
    this.redactor.add(value);
  }

  /**
   * Registers a format: everything that matches it is replaced, in every
   * method of this registry, whether or not its value was ever registered.
   * Registering the same format again changes nothing.
   *
   * @param format - What the credential looks like.
   */
  addFormat(format: SecretFormat): void {
    // `replace` needs a global pattern to replace every match, and `exec` a
    // pattern without state to look at the end of a text.
    const pattern = new RegExp(format.pattern.source, withFlag(format.pattern.flags, 'g', true));
    const partialTail = new RegExp(
      format.partialTail.source,
      withFlag(withFlag(format.partialTail.flags, 'g', false), 'y', false),
    );
    const known = this.formats.some(
      (other) => other.pattern.source === pattern.source && other.pattern.flags === pattern.flags,
    );
    if (known) return;
    this.formats.push({ pattern, partialTail });
    this.rebuild(this.now());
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
   * Redacts text whose beginning may be missing, see {@link SecretRedactor.redactPartialHead}.
   * @param text - Text that may start in the middle of a secret.
   * @returns The text with whole secrets and a partial leading one replaced.
   */
  redactPartialHead(text: string): string {
    return this.current().redactPartialHead(text);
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
    return now < this.nextDrop ? this.redactor : this.rebuild(now);
  }

  /**
   * Builds the redactor again from what is registered: the formats, the
   * permanent values and the expiring ones that are not due yet.
   *
   * @param now - Current time, milliseconds since the epoch.
   * @returns The new current redactor.
   */
  private rebuild(now: number): SecretRedactor {
    const redactor = new FormatRedactor(this.formats);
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
 * Returns regular expression flags with one of them set or cleared.
 *
 * @param flags - Flags of a regular expression.
 * @param flag - The flag.
 * @param present - Whether the result has it.
 * @returns The flags.
 */
function withFlag(flags: string, flag: string, present: boolean): string {
  const without = flags.replaceAll(flag, '');
  return present ? `${without}${flag}` : without;
}

/**
 * The server's process-wide secret registry (F07).
 *
 * @remarks
 * Filled at start with the secrets the server holds (agent credentials, the
 * admin password, the database, Redis and S3 passwords, the git host's
 * private key and webhook secret) and with known credential formats, then with every
 * repository token the git host issues, and applied
 * to every log line (`JsonLogger`) and to every event received from a
 * runner before it is stored (`EventLogService`).
 */
export const secrets = new ServerSecrets();

/**
 * Registers configured secret values and known credential formats.
 *
 * @param config - Server configuration.
 */
export function registerConfigSecrets(config: AppConfig): void {
  // A token issued before a restart can still be valid with the host disabled.
  secrets.addFormat(GITHUB_INSTALLATION_TOKEN_FORMAT);
  for (const format of GITLAB_SECRET_FORMATS) secrets.addFormat(format);
  secrets.addFormat(RUNNER_TOKEN_FORMAT);
  secrets.addFormat(MODEL_GATEWAY_TOKEN_FORMAT);
  secrets.addFormat(PERSONAL_TOKEN_FORMAT);
  secrets.addFormat(SCIM_TOKEN_FORMAT);
  secrets.add(config.agentHost.token ?? undefined);
  secrets.add(config.agentCredentials.claudeCodeOauthToken);
  secrets.add(config.agentCredentials.anthropicApiKey);
  secrets.add(config.agentCredentials.openaiApiKey);
  secrets.add(config.admin?.password);
  secrets.add(config.push.encryptionKey);
  for (const key of config.environmentKeys.texts) secrets.add(key);
  const vault = config.externalSecrets.vault?.auth;
  if (typeof vault === 'string') secrets.add(vault);
  else if (vault !== undefined) {
    secrets.add(vault.roleId);
    secrets.add(vault.secretId);
  }
  const aws = config.externalSecrets.aws?.credentials;
  secrets.add(aws?.accessKeyId);
  secrets.add(aws?.secretAccessKey);
  secrets.add(aws?.sessionToken);
  secrets.add(config.metrics?.token);
  for (const value of Object.values(config.tracing?.headers ?? {})) secrets.add(value);
  const url = URL.parse(config.databaseUrl);
  if (url !== null && url.password !== '') secrets.add(decodeURIComponent(url.password));
  if (config.eventBus.kind === 'redis') {
    const redis = URL.parse(config.eventBus.url);
    if (redis !== null && redis.password !== '') secrets.add(decodeURIComponent(redis.password));
  }
  secrets.add(config.blob.s3?.secretAccessKey);
  if (config.gitHost.provider === 'github') {
    secrets.add(config.gitHost.github.webhookSecret);
    for (const part of privateKeySecretParts(config.gitHost.github.privateKey)) secrets.add(part);
  }
}
