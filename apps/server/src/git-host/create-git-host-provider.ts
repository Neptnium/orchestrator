import { APP_SLUG } from '@app/protocol';
import type { JsonLogger } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import type { GitHostConfig } from '../config/config.js';
import { parseAppPrivateKey } from '../github/github-app-key.js';
import { GitHubGitHostProvider } from '../github/github-git-host-provider.js';
import type { GitHostProvider } from './git-host-provider.js';
import { UnconfiguredGitHostProvider } from './unconfigured-git-host-provider.js';

/**
 * Creates the {@link GitHostProvider} selected by the configuration.
 *
 * @remarks
 * The one place that connects a provider to the server's secret registry:
 * every token a provider issues is registered for redaction, the formats of
 * its tokens are registered too (so a token is redacted even by a process
 * that never saw it issued), and host messages are redacted before they
 * enter an error. Adding a host means a
 * value for `ORCH_GIT_HOST`, a branch here, and an implementation of the
 * interface.
 *
 * @param config - Git host configuration.
 * @param logger - Logger for the provider.
 * @returns The provider; `UnconfiguredGitHostProvider` when no host is configured.
 * @throws Error when the GitHub App private key cannot be parsed (the
 *   configuration loader already checked it).
 */
export function createGitHostProvider(config: GitHostConfig, logger: JsonLogger): GitHostProvider {
  switch (config.provider) {
    case 'none':
      logger.info('no git host configured');
      return new UnconfiguredGitHostProvider();
    case 'github': {
      const { appId, apiUrl, host, privateKey } = config.github;
      if (!apiUrl.startsWith('https://')) {
        logger.warn('the GitHub API URL is not HTTPS: tokens are sent in clear text', { apiUrl });
      }
      logger.info('git host configured', { host: 'github', apiUrl, repositoryHost: host });
      const provider = new GitHubGitHostProvider({
        appId,
        privateKey: parseAppPrivateKey(privateKey),
        apiUrl,
        host,
        userAgent: `${APP_SLUG}-server`,
        logger,
        redact: (text) => secrets.redact(text),
        registerSecret: (token, expiresAt) => {
          secrets.addExpiring(token, expiresAt);
        },
      });
      // By their shape too: the values above are all this process remembers,
      // and a server that restarts has forgotten the tokens it issued while
      // they are still valid.
      for (const format of provider.credentialFormats) secrets.addFormat(format);
      return provider;
    }
  }
}
