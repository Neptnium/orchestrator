import { SecretRedactor } from '@app/protocol';
import type { AppConfig } from '../config/config.js';

/**
 * The server's process-wide secret redactor (F07).
 *
 * @remarks
 * Filled at start with the secrets the server holds (agent credentials, the
 * admin password, the database password) and applied to every log line
 * (`JsonLogger`) and to every event received from a runner before it is
 * stored (`EventLogService`).
 */
export const secrets = new SecretRedactor();

/**
 * Registers the secret values of a configuration.
 *
 * @param config - Server configuration.
 */
export function registerConfigSecrets(config: AppConfig): void {
  secrets.add(config.agentCredentials.claudeCodeOauthToken);
  secrets.add(config.admin.password);
  const url = URL.parse(config.databaseUrl);
  if (url !== null && url.password !== '') secrets.add(decodeURIComponent(url.password));
}
