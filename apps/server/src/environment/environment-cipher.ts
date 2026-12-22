import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

/*
 * Encryption at rest of project environment values.
 *
 * AES-256-GCM (authenticated) with a random 96-bit nonce per value. The key
 * is derived with HKDF-SHA-256 from the 256-bit key the server reads from
 * `ORCH_ENVIRONMENT_KEY`, so the configured key is never used directly. The
 * project id and the variable name are the additional authenticated data: a
 * sealed value moved to another row (another project, another name) fails
 * to open. A stored envelope is `version (1) | nonce (12) | tag (16) |
 * ciphertext`, next to the id of the key that sealed it.
 *
 * The same configured key also seals the secrets of source control
 * connections (docs/protocol.md, "Secrets at rest"), agent accounts
 * ("Agent accounts"), issue trackers ("Issue tracker intake") and the
 * secrets of single sign-on (the identity providers' client secrets and the
 * PKCE verifiers of sign-ins in progress) and the Web Push VAPID private key,
 * each through a key derived with its
 * own HKDF info string. The purposes never share an AES key, so a value of one
 * cannot be opened as a value of another.
 */

/** Variable holding the key that seals new values. */
export const ENVIRONMENT_KEY_VARIABLE = 'ORCH_ENVIRONMENT_KEY';

/** Variable holding former keys, comma-separated, that still open values (rotation). */
export const ENVIRONMENT_PREVIOUS_KEYS_VARIABLE = 'ORCH_ENVIRONMENT_PREVIOUS_KEYS';

/** Bytes of a configured key: 256 bits. */
export const ENVIRONMENT_KEY_BYTES = 32;

/** Version byte of the envelope format. */
const ENVELOPE_VERSION = 1;

/** Bytes of the GCM nonce. */
const NONCE_BYTES = 12;

/** Bytes of the GCM authentication tag. */
const TAG_BYTES = 16;

/** Base64 (standard or URL alphabet) of 32 bytes: 43 characters and an optional `=`. */
const KEY_TEXT = /^[A-Za-z0-9+/_-]{43}=?$/;

/** HKDF info string of the key that seals project environment values. */
const ENVIRONMENT_VALUES_INFO = 'environment-values-v1';

/** HKDF info string of the key that seals the secrets of source control connections. */
const SOURCE_CONTROL_SECRETS_INFO = 'source-control-secrets-v1';
const SANDBOX_REGISTRY_SECRETS_INFO = 'sandbox-registry-secrets-v1';

/** HKDF info string of the key that seals the secrets of agent accounts. */
const AGENT_ACCOUNT_SECRETS_INFO = 'agent-account-secrets-v1';
/** HKDF info string of the key that seals the secrets of single sign-on. */
const SSO_SECRETS_INFO = 'sso-secrets-v1';

/** HKDF info string of the key that seals issue tracker credentials. */
const ISSUE_TRACKER_SECRETS_INFO = 'issue-tracker-secrets-v1';

/** HKDF info string for webhook destinations and signing secrets. */
const OUTGOING_WEBHOOKS_INFO = 'outgoing-webhooks-v1';
const RUNNER_CA_INFO = 'runner-ca-v1';

/** HKDF info string of the key that seals the installation's Web Push (VAPID) private key. */
const WEB_PUSH_INFO = 'web-push-vapid-v1';

/**
 * What a sealed value is for: each purpose has its own derived key.
 *
 * @remarks
 * `environment`: project environment values. `source_control`: the secrets
 * of source control connections (a GitHub App's private key, a GitLab
 * application secret and tokens). `agent_account`: the pasted keys and
 * tokens of agent accounts, and the sign-in codes on their way to a CLI.
 * `chat_notifications`: chat destinations. `issue_tracker`: the credentials
 * of project issue trackers. `sandbox_registry`: project registry logins.
 * `sso`: the client secrets of identity providers and the PKCE verifiers of
 * sign-ins in progress. `outgoing_webhooks`: the receiver URL and signing
 * secret. `runner_ca`: the private signing key of the internal runner CA.
 */
export type SealPurpose =
  | 'environment'
  | 'source_control'
  | 'agent_account'
  | 'chat_notifications'
  | 'issue_tracker'
  | 'sandbox_registry'
  | 'sso'
  | 'outgoing_webhooks'
  | 'runner_ca';

/** Keys derived from a configured secret to seal values for each purpose. */
export interface EnvironmentKey {
  /** Public id of the key, stored next to each value it sealed (16 hex characters). */
  readonly id: string;
  /** The AES-256 key of environment values, derived from the configured one. */
  readonly aesKey: Buffer;
  /** The AES-256 key of source control secrets, derived from the configured one. */
  readonly sourceControlKey: Buffer;
  /** The AES-256 key of agent account secrets, derived from the configured one. */
  readonly agentAccountKey: Buffer;
  /** The AES-256 key of chat destinations, derived from the configured one. */
  readonly chatNotificationsKey: Buffer;
  /** The separate AES-256 key for issue tracker credentials. */
  readonly issueTrackerKey: Buffer;
  /** The AES-256 key of project registry logins, derived from the configured one. */
  readonly sandboxRegistryKey: Buffer;
  /** The AES-256 key of single sign-on secrets, derived from the configured one. */
  readonly ssoKey: Buffer;
  /** The AES-256 key for outgoing webhook configuration. */
  readonly outgoingWebhooksKey: Buffer;
  /** The AES-256 key for the internal runner CA signing key. */
  readonly runnerCaKey: Buffer;
  /** The AES-256 key of the Web Push (VAPID) private key, derived from the configured one. */
  readonly webPushKey: Buffer;
}

/** The keys of a server: one that seals, and every one that may open. */
export interface EnvironmentKeys {
  /** Seals new values; null when the server has no key (values cannot be stored). */
  readonly current: EnvironmentKey | null;
  /** Former keys, which only open values (and let the server re-seal them). */
  readonly previous: readonly EnvironmentKey[];
  /** The configured texts of every key, registered for redaction at start. */
  readonly texts: readonly string[];
}

/** Keys of a server without `ORCH_ENVIRONMENT_KEY`. */
export const NO_ENVIRONMENT_KEYS: EnvironmentKeys = { current: null, previous: [], texts: [] };

/**
 * Reads a configured key.
 *
 * @param text - Base64 (or base64url) of 32 random bytes, for example the
 *   output of `openssl rand -base64 32`.
 * @returns The key, with its id.
 * @throws Error naming the expected format, never quoting the text.
 */
export function parseEnvironmentKey(text: string): EnvironmentKey {
  const trimmed = text.trim();
  if (!KEY_TEXT.test(trimmed)) {
    throw new Error('expected the base64 of 32 random bytes (openssl rand -base64 32)');
  }
  const raw = Buffer.from(trimmed.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
  if (raw.length !== ENVIRONMENT_KEY_BYTES) {
    throw new Error('expected the base64 of 32 random bytes (openssl rand -base64 32)');
  }
  const id = createHash('sha256')
    .update('environment-key-id\0')
    .update(raw)
    .digest('hex')
    .slice(0, 16);
  const derive = (info: string): Buffer =>
    Buffer.from(hkdfSync('sha256', raw, Buffer.alloc(0), info, ENVIRONMENT_KEY_BYTES));
  const aesKey = derive(ENVIRONMENT_VALUES_INFO);
  const sourceControlKey = derive(SOURCE_CONTROL_SECRETS_INFO);
  const agentAccountKey = derive(AGENT_ACCOUNT_SECRETS_INFO);
  const chatNotificationsKey = derive('chat-notifications-v1');
  const issueTrackerKey = derive(ISSUE_TRACKER_SECRETS_INFO);
  const sandboxRegistryKey = derive(SANDBOX_REGISTRY_SECRETS_INFO);
  const ssoKey = derive(SSO_SECRETS_INFO);
  const outgoingWebhooksKey = derive(OUTGOING_WEBHOOKS_INFO);
  const runnerCaKey = derive(RUNNER_CA_INFO);
  const webPushKey = derive(WEB_PUSH_INFO);
  raw.fill(0);
  return {
    id,
    aesKey,
    sourceControlKey,
    agentAccountKey,
    chatNotificationsKey,
    issueTrackerKey,
    sandboxRegistryKey,
    ssoKey,
    outgoingWebhooksKey,
    runnerCaKey,
    webPushKey,
  };
}

/**
 * Reads the keys of the configuration.
 *
 * @param current - `ORCH_ENVIRONMENT_KEY`, or undefined.
 * @param previous - `ORCH_ENVIRONMENT_PREVIOUS_KEYS` (comma-separated), or undefined.
 * @returns The keys; a former key equal to the current one is dropped.
 * @throws Error naming the variable at fault, never quoting a key; also
 *   when former keys are set without a current one.
 */
export function readEnvironmentKeys(
  current: string | undefined,
  previous: string | undefined,
): EnvironmentKeys {
  const named = (variable: string, text: string): EnvironmentKey => {
    try {
      return parseEnvironmentKey(text);
    } catch (error) {
      throw new Error(`${variable}: ${(error as Error).message}`, { cause: error });
    }
  };
  const key = current === undefined ? null : named(ENVIRONMENT_KEY_VARIABLE, current);
  const formerTexts = (previous ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const former = formerTexts
    .map((part) => named(ENVIRONMENT_PREVIOUS_KEYS_VARIABLE, part))
    .filter((candidate) => candidate.id !== key?.id);
  if (key === null && former.length > 0) {
    throw new Error(
      `${ENVIRONMENT_PREVIOUS_KEYS_VARIABLE}: set ${ENVIRONMENT_KEY_VARIABLE} too; former keys only open values`,
    );
  }
  const texts = [...(current === undefined ? [] : [current.trim()]), ...formerTexts];
  return { current: key, previous: former, texts };
}

/** A sealed value, as stored. */
export interface SealedValue {
  /** The envelope. */
  readonly sealed: Buffer;
  /** Id of the key that sealed it. */
  readonly keyId: string;
}

/**
 * Builds the additional authenticated data of an environment value: its row.
 *
 * @param projectId - Project of the variable.
 * @param name - Variable name.
 * @returns The text every seal and open of this row authenticates.
 */
function rowData(projectId: string, name: string): string {
  return `${projectId}\0${name}`;
}

/**
 * Returns the AES key of a purpose.
 *
 * @param key - A server key.
 * @param purpose - What the value is for.
 * @returns The derived AES-256 key.
 */
function purposeKey(key: EnvironmentKey, purpose: SealPurpose): Buffer {
  switch (purpose) {
    case 'environment':
      return key.aesKey;
    case 'source_control':
      return key.sourceControlKey;
    case 'agent_account':
      return key.agentAccountKey;
    case 'chat_notifications':
      return key.chatNotificationsKey;
    case 'issue_tracker':
      return key.issueTrackerKey;
    case 'sandbox_registry':
      return key.sandboxRegistryKey;
    case 'sso':
      return key.ssoKey;
    case 'outgoing_webhooks':
      return key.outgoingWebhooksKey;
    case 'runner_ca':
      return key.runnerCaKey;
  }
}

/**
 * Seals a value for one purpose and one place.
 *
 * @remarks
 * The additional authenticated data names where the value is stored (a row
 * and a field): the same envelope moved elsewhere does not open.
 *
 * @param purpose - What the value is for; selects the derived key.
 * @param key - The current key.
 * @param aad - Where the value is stored, for example `<id>\0<name>`.
 * @param value - The value, not empty.
 * @returns The envelope and the key's id.
 */
export function sealFor(
  purpose: SealPurpose,
  key: EnvironmentKey,
  aad: string,
  value: string,
): SealedValue {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', purposeKey(key, purpose), nonce, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const plain = Buffer.from(value, 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  plain.fill(0);
  const sealed = Buffer.concat([
    Buffer.from([ENVELOPE_VERSION]),
    nonce,
    cipher.getAuthTag(),
    ciphertext,
  ]);
  return { sealed, keyId: key.id };
}

/**
 * Seals a value for one row.
 *
 * @param key - The current key.
 * @param projectId - Project of the variable.
 * @param name - Variable name.
 * @param value - The value, not empty.
 * @returns The envelope and the key's id.
 */
export function sealValue(
  key: EnvironmentKey,
  projectId: string,
  name: string,
  value: string,
): SealedValue {
  return sealFor('environment', key, rowData(projectId, name), value);
}

/** Thrown when a value cannot be opened; its message never quotes the value. */
export class SealedValueError extends Error {
  /**
   * Builds the error.
   *
   * @param reason - Why: no key of the server has the id that sealed it
   *   (`unknown_key`), or the key that sealed it does not authenticate it
   *   (`damaged`: a damaged or moved envelope).
   */
  constructor(readonly reason: 'unknown_key' | 'damaged') {
    super(
      reason === 'unknown_key'
        ? 'The value was sealed with a key this server does not have'
        : 'The value is damaged or does not belong where it is stored',
    );
    this.name = 'SealedValueError';
  }
}

/**
 * Opens a value sealed for one purpose and one place.
 *
 * @param purpose - What the value is for; selects the derived key.
 * @param keys - The server's keys.
 * @param aad - Where the value is stored, as it was sealed.
 * @param stored - The envelope and the id of the key that sealed it.
 * @returns The value.
 * @throws SealedValueError when no key has that id, or the envelope does not authenticate.
 */
export function openFor(
  purpose: SealPurpose,
  keys: EnvironmentKeys,
  aad: string,
  stored: SealedValue,
): string {
  const key = [keys.current, ...keys.previous].find((candidate) => candidate?.id === stored.keyId);
  if (key === undefined || key === null) throw new SealedValueError('unknown_key');
  const { sealed } = stored;
  if (sealed.length < 1 + NONCE_BYTES + TAG_BYTES || sealed[0] !== ENVELOPE_VERSION) {
    throw new SealedValueError('damaged');
  }
  const nonce = sealed.subarray(1, 1 + NONCE_BYTES);
  const tag = sealed.subarray(1 + NONCE_BYTES, 1 + NONCE_BYTES + TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', purposeKey(key, purpose), nonce, {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  try {
    const plain = Buffer.concat([
      decipher.update(sealed.subarray(1 + NONCE_BYTES + TAG_BYTES)),
      decipher.final(),
    ]);
    const value = plain.toString('utf8');
    plain.fill(0);
    return value;
  } catch {
    throw new SealedValueError('damaged');
  }
}

/**
 * Opens a sealed value.
 *
 * @param keys - The server's keys.
 * @param projectId - Project of the variable.
 * @param name - Variable name.
 * @param stored - The envelope and the id of the key that sealed it.
 * @returns The value.
 * @throws SealedValueError when no key has that id, or the envelope does not authenticate.
 */
export function openValue(
  keys: EnvironmentKeys,
  projectId: string,
  name: string,
  stored: SealedValue,
): string {
  return openFor('environment', keys, rowData(projectId, name), stored);
}
