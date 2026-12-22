import type { JsonLogger } from '../common/logger.js';
import { ENVIRONMENT_KEY_VARIABLE, type EnvironmentKeys } from './environment-cipher.js';

/*
 * The start-up warning of a server without `ORCH_ENVIRONMENT_KEY`. The key
 * is optional, so a server without it starts; this line says what is off
 * and where the key goes. With Docker Compose the server only gets the
 * variables the compose file lists and the secrets file: a key written in
 * `deploy/compose/.env` never reaches it, and `docker compose restart` does
 * not read env files again. Web Push seals its key with a key derived from
 * it, so it is off too.
 */

/**
 * Message of the start-up warning of a server without `ORCH_ENVIRONMENT_KEY`:
 * what cannot be stored, which key to set (the one it used before, if it
 * stored data: a new key cannot open it; a new one only for a first setup),
 * where it goes (with Docker Compose: the secrets file, not the compose
 * `.env`), that the server must be recreated, to back it up, and where the
 * details are. It never holds a key.
 */
export const MISSING_ENVIRONMENT_KEY_WARNING =
  `no ${ENVIRONMENT_KEY_VARIABLE}: project environment values and source control connections ` +
  '(GitHub, GitLab) cannot be stored, and Web Push is off. On an installation that stored them before, set the key ' +
  'it used: a new key cannot open them. For a first setup, set it to the output of ' +
  '"openssl rand -base64 32". With Docker Compose, put it in the secrets file (ORCH_SECRETS_FILE, ' +
  'default .env.secrets at the repository root; deploy/compose/.env does not reach the server), ' +
  'then recreate the server with "docker compose -f deploy/compose/docker-compose.yml up -d" ' +
  '(a restart keeps the old environment). Back the key up. See README.md, "Encryption key".';

/**
 * Logs {@link MISSING_ENVIRONMENT_KEY_WARNING}, once, when the server has no
 * key that seals new values.
 *
 * @param keys - The server's keys (`AppConfig.environmentKeys`).
 * @param logger - Where the warning goes.
 * @returns True when it warned.
 */
export function warnWithoutEnvironmentKey(
  keys: EnvironmentKeys,
  logger: Pick<JsonLogger, 'warn'>,
): boolean {
  if (keys.current !== null) return false;
  logger.warn(MISSING_ENVIRONMENT_KEY_WARNING);
  return true;
}
