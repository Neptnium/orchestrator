import { describe, expect, it } from 'vitest';
import {
  adminModelApiKeyPath,
  adminModelApiKeysPath,
  AGENT_CREDENTIAL_ENV_NAMES,
  AgentCredentialPayloadSchema,
  findModelGatewayRoute,
  MODEL_API_KEY_ERROR_CODES,
  MODEL_API_KEY_HTTP_STATUS,
  MODEL_GATEWAY_ANTHROPIC_ERROR_TYPES,
  MODEL_GATEWAY_API_OF_DRIVER,
  MODEL_GATEWAY_APIS,
  MODEL_GATEWAY_ERROR_CODES,
  MODEL_GATEWAY_HTTP_STATUS,
  MODEL_GATEWAY_ROUTES,
  MODEL_GATEWAY_TOKEN_ENV,
  ModelApiKeyInputSchema,
  ModelGatewayTokenSchema,
  modelGatewayBasePath,
  modelGatewayBaseUrl,
  RUNNER_CAPABILITIES,
  SECRET_ENV_NAMES,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ec1';
// Dummy values: real credentials never appear in tests.
const TOKEN = `mgw_${'A'.repeat(43)}`;

describe('model gateway routes', () => {
  it('gives each CLI the base URL it appends its own paths to', () => {
    expect(modelGatewayBasePath('anthropic')).toBe('/api/model-gateway/anthropic');
    expect(modelGatewayBasePath('openai')).toBe('/api/model-gateway/openai/v1');
    expect(modelGatewayBaseUrl('http://server:3000/', 'anthropic')).toBe(
      'http://server:3000/api/model-gateway/anthropic',
    );
    // Claude Code posts to `${ANTHROPIC_BASE_URL}/v1/messages`; Codex to `${base_url}/responses`.
    expect(
      findModelGatewayRoute('POST', `${modelGatewayBasePath('anthropic')}/v1/messages`),
    ).toEqual(MODEL_GATEWAY_ROUTES[0]);
    expect(
      findModelGatewayRoute('POST', `${modelGatewayBasePath('openai')}/responses`),
    ).toMatchObject({
      api: 'openai',
      path: '/v1/responses',
      operation: 'responses',
    });
  });

  it('relays nothing but its routes', () => {
    expect(findModelGatewayRoute('GET', '/api/model-gateway/anthropic/v1/messages')).toBeNull();
    expect(findModelGatewayRoute('HEAD', '/api/model-gateway/anthropic/api/hello')).toBeNull();
    expect(findModelGatewayRoute('GET', '/api/model-gateway/anthropic/v1/models')).toBeNull();
    expect(findModelGatewayRoute('POST', '/api/model-gateway/openai/v1/messages')).toBeNull();
    expect(findModelGatewayRoute('POST', '/api/model-gateway/anthropic/v1/messages/')).toBeNull();
    expect(
      findModelGatewayRoute('POST', '/api/model-gateway/anthropic/v1/../v1/messages'),
    ).toBeNull();
  });

  it('maps each real driver to its API and every code to a status and an Anthropic type', () => {
    expect(MODEL_GATEWAY_API_OF_DRIVER).toEqual({
      'claude-code': 'anthropic',
      codex: 'openai',
      fake: null,
    });
    for (const code of MODEL_GATEWAY_ERROR_CODES) {
      expect(MODEL_GATEWAY_HTTP_STATUS[code]).toBeGreaterThanOrEqual(400);
      expect(MODEL_GATEWAY_ANTHROPIC_ERROR_TYPES[code]).toMatch(/_error$|^request_too_large$/);
    }
    for (const code of MODEL_API_KEY_ERROR_CODES) {
      expect(MODEL_API_KEY_HTTP_STATUS[code]).toBeGreaterThanOrEqual(400);
    }
  });
});

describe('gateway token', () => {
  it('has a recognizable format, carried in a credential variable that is a secret', () => {
    expect(ModelGatewayTokenSchema.safeParse(TOKEN).success).toBe(true);
    expect(ModelGatewayTokenSchema.safeParse(`mgw_${'A'.repeat(42)}`).success).toBe(false);
    expect(ModelGatewayTokenSchema.safeParse(`runner_${'A'.repeat(43)}`).success).toBe(false);
    for (const api of MODEL_GATEWAY_APIS) {
      const name = MODEL_GATEWAY_TOKEN_ENV[api];
      expect(AGENT_CREDENTIAL_ENV_NAMES).toContain(name);
      expect(SECRET_ENV_NAMES).toContain(name);
    }
    expect(RUNNER_CAPABILITIES).toContain('model_gateway');
  });

  it('is the only variable of a gateway credential, in the API variable', () => {
    const gateway = {
      variables: [{ name: 'ANTHROPIC_AUTH_TOKEN', value: TOKEN }],
      modelGateway: { api: 'anthropic' },
    };
    expect(AgentCredentialPayloadSchema.parse(gateway)).toEqual(gateway);
    expect(
      AgentCredentialPayloadSchema.safeParse({
        ...gateway,
        modelGateway: { api: 'openai' },
      }).success,
    ).toBe(false);
    expect(
      AgentCredentialPayloadSchema.safeParse({
        ...gateway,
        variables: [...gateway.variables, { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: TOKEN }],
      }).success,
    ).toBe(false);
    // Without the gateway, a credential is what it was.
    expect(
      AgentCredentialPayloadSchema.parse({
        variables: [{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: TOKEN }],
      }),
    ).toEqual({ variables: [{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: TOKEN }] });
  });
});

describe('API key routes', () => {
  it('has a path per user and API, and refuses an id that is not a UUID', () => {
    expect(adminModelApiKeysPath(ID)).toBe(`/api/admin/users/${ID}/model-api-keys`);
    expect(adminModelApiKeyPath(ID, 'openai')).toBe(`/api/admin/users/${ID}/model-api-keys/openai`);
    expect(() => adminModelApiKeysPath('../setup')).toThrow();
  });

  it('accepts a key the redactor can catch, without spaces or control characters', () => {
    expect(ModelApiKeyInputSchema.safeParse({ apiKey: 'dummy-key-123' }).success).toBe(true);
    expect(ModelApiKeyInputSchema.safeParse({ apiKey: 'short' }).success).toBe(false);
    expect(ModelApiKeyInputSchema.safeParse({ apiKey: 'dummy key 123' }).success).toBe(false);
    expect(ModelApiKeyInputSchema.safeParse({ apiKey: 'dummy-key\n123' }).success).toBe(false);
  });
});
