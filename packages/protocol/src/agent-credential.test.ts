import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AGENT_CREDENTIAL_ENV_NAMES,
  AGENT_CREDENTIAL_KEY_ENV,
  AGENT_CREDENTIAL_ERROR_CODES,
  AGENT_CREDENTIAL_HTTP_STATUS,
  AgentCredentialErrorSchema,
  AgentCredentialPayloadSchema,
  agentCredentialAad,
  AgentCredentialRequestSchema,
  AgentCredentialResponseSchema,
  isReservedEnvName,
  MAX_AGENT_CREDENTIAL_VALUE_LENGTH,
  MIN_SECRET_LENGTH,
  runnerAgentCredentialPath,
  SealedAgentCredentialSchema,
  SECRET_ENV_NAMES,
} from './index.js';

/** The known-answer test vector the server's sealer and the runner's opener are checked against. */
const VECTOR = JSON.parse(
  readFileSync(new URL('../test/fixtures/agent-credential-seal-v1.json', import.meta.url), 'utf8'),
) as { sessionId: string; requestId: string; plaintext: string; sealed: unknown };

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ec1';
// A dummy value: real credentials never appear in tests.
const DUMMY = 'dummy-agent-credential-for-tests';

describe('agent credential route', () => {
  it('has a path per session and refuses an id that is not a UUID', () => {
    expect(runnerAgentCredentialPath(ID)).toBe(`/api/runner/sessions/${ID}/agent-credential`);
    expect(() => runnerAgentCredentialPath('../environment')).toThrow();
  });

  it('only sets known credential variables and preserves the shared Gemini name', () => {
    for (const name of AGENT_CREDENTIAL_ENV_NAMES) {
      expect(SECRET_ENV_NAMES).toContain(name);
      expect(isReservedEnvName(name)).toBe(name !== 'GEMINI_API_KEY');
    }
    // The runner and the git host tokens are never an agent credential.
    for (const name of ['ORCH_RUNNER_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN']) {
      expect(AGENT_CREDENTIAL_ENV_NAMES).not.toContain(name);
    }
  });

  it('answers a sealed credential, or null, with the request id', () => {
    expect(AgentCredentialRequestSchema.parse({ requestId: ID })).toEqual({ requestId: ID });
    const sealed = SealedAgentCredentialSchema.parse(VECTOR.sealed);
    expect(AgentCredentialResponseSchema.parse({ requestId: ID, sealed })).toEqual({
      requestId: ID,
      sealed,
    });
    // No credential is a valid answer (Codex, the fake driver).
    expect(AgentCredentialResponseSchema.parse({ requestId: ID, sealed: null })).toEqual({
      requestId: ID,
      sealed: null,
    });
    // Never a value in clear.
    expect(
      AgentCredentialResponseSchema.safeParse({
        requestId: ID,
        variables: [{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: DUMMY }],
      }).success,
    ).toBe(false);
    expect(SealedAgentCredentialSchema.safeParse({ ...sealed, algorithm: 'A256GCM' }).success).toBe(
      false,
    );
    expect(SealedAgentCredentialSchema.safeParse({ ...sealed, tag: 'AAAA' }).success).toBe(false);
  });

  it('binds a sealed credential to its session and request', () => {
    expect(agentCredentialAad(VECTOR.sessionId, VECTOR.requestId)).toBe(
      `agent-credential/v1\n${VECTOR.sessionId}\n${VECTOR.requestId}`,
    );
    // The test vector holds a payload of this schema.
    expect(AgentCredentialPayloadSchema.parse(JSON.parse(VECTOR.plaintext))).toEqual({
      variables: [{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'test-vector-value-not-a-real-token' }],
    });
    // The sandbox key is a secret the runner removes from children.
    expect(SECRET_ENV_NAMES).toContain(AGENT_CREDENTIAL_KEY_ENV);
  });

  it('refuses other names, repeated names and values it could not redact', () => {
    const parses = (variables: unknown): boolean =>
      AgentCredentialPayloadSchema.safeParse({ variables }).success;
    expect(parses([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: DUMMY }])).toBe(true);
    expect(parses([])).toBe(false);
    expect(parses([{ name: 'ORCH_RUNNER_TOKEN', value: DUMMY }])).toBe(false);
    expect(parses([{ name: 'PATH', value: DUMMY }])).toBe(false);
    expect(parses([{ name: 'LD_PRELOAD', value: DUMMY }])).toBe(false);
    expect(
      parses([
        { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: DUMMY },
        { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: `${DUMMY}-2` },
      ]),
    ).toBe(false);
    expect(
      parses([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'x'.repeat(MIN_SECRET_LENGTH - 1) }]),
    ).toBe(false);
    expect(
      parses([
        {
          name: 'CLAUDE_CODE_OAUTH_TOKEN',
          value: 'x'.repeat(MAX_AGENT_CREDENTIAL_VALUE_LENGTH + 1),
        },
      ]),
    ).toBe(false);
    expect(parses([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: `${DUMMY}\0` }])).toBe(false);
  });

  it('has its error codes and statuses', () => {
    const body = {
      statusCode: 409,
      error: 'Conflict',
      message: 'CLAUDE_CODE_OAUTH_TOKEN is not configured on the server',
      code: 'not_configured',
    };
    expect(AgentCredentialErrorSchema.parse(body)).toEqual({ ...body, requestId: null });
    expect(Object.keys(AGENT_CREDENTIAL_HTTP_STATUS).sort()).toEqual(
      [...AGENT_CREDENTIAL_ERROR_CODES].sort(),
    );
    expect(AGENT_CREDENTIAL_HTTP_STATUS).toEqual({
      unauthorized: 401,
      token_superseded: 401,
      insufficient_scope: 403,
      not_found: 404,
      session_closed: 410,
      not_configured: 409,
      no_sandbox_key: 409,
      internal: 500,
    });
  });
});
