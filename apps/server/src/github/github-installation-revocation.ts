import { APP_SLUG } from '@app/protocol';
import { secrets } from '../common/secrets.js';
import { GitHostError } from '../git-host/git-host-provider.js';
import { GitHubHttp } from './github-http.js';

/**
 * Revokes the installation token that authenticates a GitHub deletion request.
 *
 * @param apiUrl - The API base that issued the bearer.
 * @param token - The exclusive installation bearer to revoke.
 * @param expiresAt - Its expiry, for server-side redaction.
 * @param signal - The revocation job's cancellation signal.
 * @returns GitHub accepted the revocation, or the token was already invalid.
 * @throws GitHostError when GitHub has not confirmed the token is unusable.
 */
export async function revokeGitHubInstallationToken(
  apiUrl: string,
  token: string,
  expiresAt: Date,
  signal: AbortSignal,
): Promise<'revoked' | 'already_invalid'> {
  secrets.addExpiring(token, expiresAt);
  const http = new GitHubHttp({
    apiUrl,
    userAgent: `${APP_SLUG}-server`,
    redact: (text) => secrets.redact(text),
    maxRetries: 0,
  });
  try {
    await http.request({
      method: 'DELETE',
      path: '/installation/token',
      auth: { token, scope: 'installation-revocation', rateLimitKey: 'installation-revocation' },
      signal,
    });
    return 'revoked';
  } catch (error) {
    if (error instanceof GitHostError && error.status === 401) return 'already_invalid';
    throw error;
  }
}
