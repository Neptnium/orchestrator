import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_UPLOAD_ERROR_CODES,
  ARTIFACT_UPLOAD_HTTP_STATUS,
  ArtifactUploadErrorSchema,
  ATTACHMENT_DOWNLOAD_ERROR_CODES,
  ATTACHMENT_DOWNLOAD_HTTP_STATUS,
  GIT_CREDENTIAL_ERROR_CODES,
  GIT_CREDENTIAL_ERROR_HTTP_STATUS,
  GitCredentialErrorSchema,
  isRetryableArtifactUploadError,
  isRetryableGitCredentialError,
  RUNNER_AUTH_ERROR_CODES,
  RUNNER_AUTH_HTTP_STATUS,
  RUNNER_ENVIRONMENT_ERROR_CODES,
  RUNNER_ENVIRONMENT_HTTP_STATUS,
  RUNNER_TOKEN_SCOPES,
  RunnerAuthErrorSchema,
  RunnerTokenScopeSchema,
} from './index.js';

describe('runner token scopes', () => {
  it('names the scopes the server checks', () => {
    expect(RUNNER_TOKEN_SCOPES).toEqual(['events', 'agent_credential', 'git', 'agent_host']);
    expect(RunnerTokenScopeSchema.safeParse('admin').success).toBe(false);
  });

  it('answers 401 for an invalid or superseded token and 403 for a missing scope', () => {
    expect(RUNNER_AUTH_HTTP_STATUS).toEqual({
      unauthorized: 401,
      token_superseded: 401,
      insufficient_scope: 403,
    });
    expect(
      RunnerAuthErrorSchema.parse({
        statusCode: 403,
        error: 'Forbidden',
        message: 'The runner token lacks the events scope',
        code: 'insufficient_scope',
      }).code,
    ).toBe('insufficient_scope');
  });

  it.each([
    ['git credential', GIT_CREDENTIAL_ERROR_CODES, GIT_CREDENTIAL_ERROR_HTTP_STATUS],
    ['environment', RUNNER_ENVIRONMENT_ERROR_CODES, RUNNER_ENVIRONMENT_HTTP_STATUS],
    ['attachment download', ATTACHMENT_DOWNLOAD_ERROR_CODES, ATTACHMENT_DOWNLOAD_HTTP_STATUS],
    ['artifact upload', ARTIFACT_UPLOAD_ERROR_CODES, ARTIFACT_UPLOAD_HTTP_STATUS],
  ] as const)(
    'gives the %s route every refusal code with its status',
    (_route, codes, statuses) => {
      expect(codes.slice(0, RUNNER_AUTH_ERROR_CODES.length)).toEqual([...RUNNER_AUTH_ERROR_CODES]);
      for (const code of RUNNER_AUTH_ERROR_CODES) {
        expect((statuses as Record<string, number>)[code]).toBe(RUNNER_AUTH_HTTP_STATUS[code]);
      }
    },
  );

  it('does not retry a refused token', () => {
    for (const code of RUNNER_AUTH_ERROR_CODES) {
      expect(isRetryableGitCredentialError(code)).toBe(false);
      expect(isRetryableArtifactUploadError(code)).toBe(false);
    }
    const body = { statusCode: 401, error: 'Unauthorized', message: 'm', code: 'token_superseded' };
    expect(GitCredentialErrorSchema.parse(body).code).toBe('token_superseded');
    expect(ArtifactUploadErrorSchema.parse(body).code).toBe('token_superseded');
  });
});
