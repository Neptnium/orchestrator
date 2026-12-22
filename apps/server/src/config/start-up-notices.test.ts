import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { DEPRECATED_MESSAGE, REFUSED_MESSAGE } from './legacy-environment.js';
import {
  GIT_HOST_NOT_VALID_MESSAGE,
  GIT_HOST_REFUSED_MESSAGE,
  readImportMarks,
  startUpNotices,
} from './start-up-notices.js';

const base = { ORCH_DATABASE_URL: 'postgres://x' };

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();

const notices = (env: Record<string, string>, imported: string[] = []) =>
  startUpNotices(env, loadConfig(env), new Set(imported));

describe('what the server says at start-up about its environment', () => {
  it('says nothing for an environment without the variables that left it', () => {
    expect(notices(base)).toEqual([]);
    expect(
      notices({ ...base, ORCH_GITHUB_APP_ID: '424242', ORCH_GITHUB_APP_PRIVATE_KEY: pem }),
    ).toEqual([]);
  });

  it('starts when the selector of the git host is left behind without its App', () => {
    // docs/upgrade.md: an operator removes the ORCH_GITHUB_* variables after
    // their import and forgets ORCH_GIT_HOST=github.
    const env = { ...base, ORCH_GIT_HOST: 'github' };
    expect(loadConfig(env).gitHost).toEqual({ provider: 'none' });
    expect(notices(env, ['sourceControl.githubApp'])).toEqual([
      {
        level: 'warn',
        message: GIT_HOST_NOT_VALID_MESSAGE,
        fields: {
          problems: [
            'ORCH_GITHUB_APP_ID: required for the GitHub git host',
            'ORCH_GITHUB_APP_PRIVATE_KEY: required for the GitHub git host (or ORCH_GITHUB_APP_PRIVATE_KEY_FILE)',
          ],
          page: 'Settings › Source control',
        },
      },
    ]);
  });

  it('refuses a GitHub App that is not valid, as an error until one was imported', () => {
    const env = {
      ...base,
      ORCH_GITHUB_APP_ID: '424242',
      ORCH_GITHUB_APP_PRIVATE_KEY: pem,
      // A weak secret would let anyone forge a webhook: the App is not used.
      ORCH_GITHUB_WEBHOOK_SECRET: 'short-secret',
    };
    const config = loadConfig(env);
    expect(config.gitHost).toEqual({ provider: 'none' });
    const [refused] = notices(env);
    expect(refused).toEqual({
      level: 'error',
      message: GIT_HOST_REFUSED_MESSAGE,
      fields: {
        problems: ['ORCH_GITHUB_WEBHOOK_SECRET: must have 16 characters or more'],
        page: 'Settings › Source control',
      },
    });
    expect(JSON.stringify(refused)).not.toContain('short-secret');
    expect(notices(env, ['sourceControl.githubApp']).map(({ level }) => level)).toEqual(['warn']);
  });

  it('reads an empty agent credential as not set', () => {
    const config = loadConfig({
      ...base,
      CLAUDE_CODE_OAUTH_TOKEN: '',
      ANTHROPIC_API_KEY: '',
      OPENAI_API_KEY: '',
    });
    expect(config.agentCredentials).toEqual({
      claudeCodeOauthToken: null,
      anthropicApiKey: null,
      openaiApiKey: null,
    });
  });

  it('lists the deprecated constants and the refused settings together, once', () => {
    const env = {
      ...base,
      ORCH_MAX_USER_STREAMS: '250',
      ORCH_EGRESS_ALLOWLIST: '*',
      ORCH_GIT_HOST: 'gitlab',
    };
    expect(notices(env).map(({ level, message }) => [level, message])).toEqual([
      ['warn', DEPRECATED_MESSAGE],
      ['error', REFUSED_MESSAGE],
      ['error', GIT_HOST_REFUSED_MESSAGE],
    ]);
  });

  it('counts nothing as imported when the database does not answer', async () => {
    // Nothing listens there: the strict side, and no exception.
    expect(await readImportMarks('postgres://orch@127.0.0.1:9/none', 2000)).toEqual(new Set());
  });
});
