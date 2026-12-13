import { describe, expect, it } from 'vitest';
import { AgentCredentialNotConfigured } from './agent-credential-provider.js';
import {
  CLAUDE_TOKEN_NOT_CONFIGURED,
  EnvAgentCredentialProvider,
} from './env-agent-credential-provider.js';

// A dummy value: real credentials are never used in tests.
const TOKEN = 'dummy-claude-token-for-tests';
const SESSION = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ec1';
const SUBJECT = {
  sessionId: SESSION,
  ownerId: '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ec2',
  sandbox: { id: '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ec3', generation: 1, runnerCapabilities: [] },
  peerAddress: '127.0.0.1',
};

describe('EnvAgentCredentialProvider', () => {
  it('gives claude-code the Claude token of the server environment', async () => {
    const provider = new EnvAgentCredentialProvider({ claudeCodeOauthToken: TOKEN });
    await expect(provider.credentialFor({ ...SUBJECT, driver: 'claude-code' })).resolves.toEqual({
      variables: [{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: TOKEN }],
    });
  });

  it('gives Codex and the fake driver no credential, whether or not a token is set', async () => {
    for (const token of [TOKEN, null]) {
      const provider = new EnvAgentCredentialProvider({ claudeCodeOauthToken: token });
      for (const driver of ['codex', 'fake'] as const) {
        await expect(provider.credentialFor({ ...SUBJECT, driver })).resolves.toEqual({
          variables: [],
        });
      }
    }
  });

  it('says what is missing when claude-code asks and no token is set', async () => {
    const provider = new EnvAgentCredentialProvider({ claudeCodeOauthToken: null });
    const failure = provider.credentialFor({ ...SUBJECT, driver: 'claude-code' });
    await expect(failure).rejects.toBeInstanceOf(AgentCredentialNotConfigured);
    await expect(failure).rejects.toMatchObject({
      driver: 'claude-code',
      message: CLAUDE_TOKEN_NOT_CONFIGURED,
    });
  });
});
