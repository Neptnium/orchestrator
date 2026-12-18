import { rm } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Removes credentials stored outside the managed account mount. Codex may
 * link to an account volume, so remove the link from the session home only.
 * @param sessionDir - Runner session state directory on the retained volume.
 * @param dataDir - Runner data directory containing the legacy Codex home.
 */
export async function removeHandoffCredentials(sessionDir: string, dataDir: string): Promise<void> {
  const paths = [
    join(sessionDir, 'claude', '.credentials.json'),
    join(sessionDir, 'home', '.claude', '.credentials.json'),
    join(sessionDir, 'home', '.codex', 'auth.json'),
    join(sessionDir, 'home', '.gemini', 'oauth_creds.json'),
    join(sessionDir, 'home', '.git-credentials'),
    join(sessionDir, 'home', '.config', 'git', 'credentials'),
    join(sessionDir, 'home', '.config', 'gh', 'hosts.yml'),
    join(sessionDir, 'home', '.config', 'glab-cli', 'config.yml'),
    join(dataDir, 'codex-home', 'auth.json'),
  ];
  await Promise.all(paths.map((path) => rm(path, { force: true })));
}
