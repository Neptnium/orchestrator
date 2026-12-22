import type { EnvironmentKeys } from '../environment/environment-cipher.js';

/** Retired variable that held a separate Web Push sealing key. */
export const RETIRED_PUSH_KEY_VARIABLE = 'ORCH_PUSH_ENCRYPTION_KEY';

/**
 * Web Push settings. The keys are available only in the server process.
 *
 * @remarks
 * The VAPID private key is sealed with a key derived from
 * `ORCH_ENVIRONMENT_KEY` (HKDF, its own info string), so Web Push needs no
 * variable of its own and is on whenever that key is set.
 */
export interface PushConfig {
  /** AES-256 key that seals the VAPID private key, or null when push is off (no `ORCH_ENVIRONMENT_KEY`). */
  sealingKey: Buffer | null;
  /** Keys derived from `ORCH_ENVIRONMENT_PREVIOUS_KEYS`: they open a row sealed before a rotation, which is then resealed. */
  formerKeys: readonly Buffer[];
  /**
   * Text of the retired `ORCH_PUSH_ENCRYPTION_KEY`, or null when unset. Used
   * only once, to reseal a VAPID key stored before the derivation. Secret:
   * registered for redaction, never logged.
   */
  retiredKey: string | null;
}

/**
 * Builds the Web Push settings from the server's keys.
 * @param keys - The server's environment keys (`AppConfig.environmentKeys`).
 * @param retired - Value of the retired `ORCH_PUSH_ENCRYPTION_KEY`, if any.
 * @returns Settings enabling push whenever `ORCH_ENVIRONMENT_KEY` is set. The
 *   retired value is never validated: a bad one only fails to open the row.
 */
export function loadPushConfig(keys: EnvironmentKeys, retired: string | undefined): PushConfig {
  return {
    sealingKey: keys.current?.webPushKey ?? null,
    formerKeys: keys.previous.map((key) => key.webPushKey),
    retiredKey: retired === undefined || retired.trim() === '' ? null : retired.trim(),
  };
}

/**
 * Decodes the retired key leniently.
 * @param text - Configured base64url text.
 * @returns The 32-byte key, or null when the text is not one.
 */
export function decodeRetiredPushKey(text: string | null): Buffer | null {
  if (text === null) return null;
  const key = Buffer.from(text, 'base64url');
  return key.length === 32 ? key : null;
}

/**
 * The start-up warning of a server that still sets the retired variable.
 * @param config - Web Push settings.
 * @returns The warning, or null when the variable is unset. It never holds a key.
 */
export function retiredPushKeyWarning(config: PushConfig): string | null {
  if (config.retiredKey === null) return null;
  return (
    `${RETIRED_PUSH_KEY_VARIABLE} is no longer used: Web Push seals its key with a key derived ` +
    'from ORCH_ENVIRONMENT_KEY. A VAPID key it sealed is resealed at start-up; remove the ' +
    'variable from the secrets file once the server has started.' +
    (config.sealingKey === null ? ' Web Push stays off until ORCH_ENVIRONMENT_KEY is set.' : '')
  );
}
