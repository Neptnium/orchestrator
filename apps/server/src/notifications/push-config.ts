/** Web Push settings. The wrapping key is available only in the server process. */
export interface PushConfig {
  /** Base64url-encoded AES-256 key, or null when push is disabled. */
  encryptionKey: string | null;
}

/**
 * Validates the optional Web Push encryption key without including its value in errors.
 * @param value - Configured base64url key.
 * @returns Settings enabling push only when a valid key is present.
 * @throws Error if the configured key is not a canonical 32-byte value.
 */
export function loadPushConfig(value: string | undefined): PushConfig {
  if (value === undefined || value === '') return { encryptionKey: null };
  const key = Buffer.from(value, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== value) {
    throw new Error(
      'Invalid configuration: ORCH_PUSH_ENCRYPTION_KEY must be 32 bytes in base64url',
    );
  }
  return { encryptionKey: value };
}
