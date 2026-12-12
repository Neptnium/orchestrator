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

/** A key that seals or opens environment values. */
export interface EnvironmentKey {
  /** Public id of the key, stored next to each value it sealed (16 hex characters). */
  readonly id: string;
  /** The AES-256 key derived from the configured one. */
  readonly aesKey: Buffer;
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
  const aesKey = Buffer.from(
    hkdfSync('sha256', raw, Buffer.alloc(0), 'environment-values-v1', ENVIRONMENT_KEY_BYTES),
  );
  raw.fill(0);
  return { id, aesKey };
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
 * Builds the additional authenticated data of a value: its row.
 *
 * @param projectId - Project of the variable.
 * @param name - Variable name.
 * @returns The bytes every seal and open of this row authenticates.
 */
function rowData(projectId: string, name: string): Buffer {
  return Buffer.from(`${projectId}\0${name}`, 'utf8');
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
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key.aesKey, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(rowData(projectId, name));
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

/** Thrown when a value cannot be opened; its message never quotes the value. */
export class SealedValueError extends Error {
  /**
   * Builds the error.
   *
   * @param reason - Why: unknown key, or a damaged or moved envelope.
   */
  constructor(reason: 'unknown_key' | 'damaged') {
    super(
      reason === 'unknown_key'
        ? 'The value was sealed with a key this server does not have'
        : 'The value is damaged or does not belong to this variable',
    );
    this.name = 'SealedValueError';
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
  const key = [keys.current, ...keys.previous].find((candidate) => candidate?.id === stored.keyId);
  if (key === undefined || key === null) throw new SealedValueError('unknown_key');
  const { sealed } = stored;
  if (sealed.length < 1 + NONCE_BYTES + TAG_BYTES || sealed[0] !== ENVELOPE_VERSION) {
    throw new SealedValueError('damaged');
  }
  const nonce = sealed.subarray(1, 1 + NONCE_BYTES);
  const tag = sealed.subarray(1 + NONCE_BYTES, 1 + NONCE_BYTES + TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key.aesKey, nonce, {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(rowData(projectId, name));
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
