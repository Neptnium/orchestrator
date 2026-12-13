import { z } from 'zod';
import { type AgentDriverId, IdSchema, MIN_SECRET_LENGTH, TimestampSchema } from './common.js';

/*
 * The model gateway: routes of the server that relay an agent CLI's model
 * requests to the vendor's API, adding the API key of the session's user on
 * the way. The key stays on the server; the agent process gets the gateway's
 * URL and a short-lived token bound to its session and to its sandbox's
 * generation. See docs/protocol.md, "Model gateway".
 */

/** The vendor APIs the gateway relays: the Anthropic Messages API and the OpenAI Responses API. */
export const MODEL_GATEWAY_APIS = ['anthropic', 'openai'] as const;

/** Schema of a vendor API of the gateway. */
export const ModelGatewayApiSchema = z.enum(MODEL_GATEWAY_APIS);

/** A vendor API of the gateway, see {@link MODEL_GATEWAY_APIS}. */
export type ModelGatewayApi = z.infer<typeof ModelGatewayApiSchema>;

/**
 * The API each driver's CLI calls through the gateway: Claude Code the
 * Anthropic Messages API, Codex the OpenAI Responses API. The fake driver
 * calls no model.
 */
export const MODEL_GATEWAY_API_OF_DRIVER: Readonly<Record<AgentDriverId, ModelGatewayApi | null>> =
  {
    'claude-code': 'anthropic',
    codex: 'openai',
    fake: null,
  };

/** Path prefix of every gateway route, relative to the server's URL. */
export const MODEL_GATEWAY_PATH = '/api/model-gateway';

/**
 * Path of an API's base URL on the gateway, relative to the server's URL.
 *
 * @remarks
 * What the agent CLI takes as its base URL: Claude Code appends
 * `/v1/messages` to `ANTHROPIC_BASE_URL`, so the Anthropic base has no
 * version; Codex appends `/responses` to its provider's `base_url`, so the
 * OpenAI base ends with `/v1`.
 *
 * @param api - The vendor API.
 * @returns For example `/api/model-gateway/anthropic`.
 */
export function modelGatewayBasePath(api: ModelGatewayApi): string {
  return api === 'anthropic'
    ? `${MODEL_GATEWAY_PATH}/anthropic`
    : `${MODEL_GATEWAY_PATH}/openai/v1`;
}

/** What a gateway route does, recorded with each request's usage. */
export const MODEL_GATEWAY_OPERATIONS = ['messages', 'count_tokens', 'responses'] as const;

/** A gateway route's operation, see {@link MODEL_GATEWAY_OPERATIONS}. */
export type ModelGatewayOperation = (typeof MODEL_GATEWAY_OPERATIONS)[number];

/** One route the gateway relays. */
export interface ModelGatewayRoute {
  /** The vendor API. */
  readonly api: ModelGatewayApi;
  /** HTTP method. */
  readonly method: 'POST';
  /** Path after the API's prefix (`/api/model-gateway/<api>`), the same on the vendor's side. */
  readonly path: string;
  /** What it does. */
  readonly operation: ModelGatewayOperation;
}

/**
 * Every route the gateway relays; anything else answers `not_found`.
 *
 * @remarks
 * The endpoints each CLI calls with a custom base URL. Claude Code
 * (code.claude.com/docs/en/llm-gateway-protocol.md): `POST /v1/messages`
 * (streamed or not, with `?beta=true`) and, optionally,
 * `POST /v1/messages/count_tokens`; its connection-warming `HEAD /api/hello`
 * and its opt-in model discovery (`GET /v1/models`) may be refused without
 * breaking anything. Codex with a custom provider (`wire_api = "responses"`,
 * learn.chatgpt.com/docs/enterprise/gateway-compatibility.md):
 * `POST /v1/responses` (streamed). The query string is relayed as it is.
 */
export const MODEL_GATEWAY_ROUTES: readonly ModelGatewayRoute[] = [
  { api: 'anthropic', method: 'POST', path: '/v1/messages', operation: 'messages' },
  {
    api: 'anthropic',
    method: 'POST',
    path: '/v1/messages/count_tokens',
    operation: 'count_tokens',
  },
  { api: 'openai', method: 'POST', path: '/v1/responses', operation: 'responses' },
];

/**
 * Finds the route of a request to the gateway.
 *
 * @param method - HTTP method.
 * @param pathname - Path of the request, without the query string.
 * @returns The route, or null when the gateway does not relay it.
 */
export function findModelGatewayRoute(method: string, pathname: string): ModelGatewayRoute | null {
  return (
    MODEL_GATEWAY_ROUTES.find(
      (route) =>
        route.method === method && pathname === `${MODEL_GATEWAY_PATH}/${route.api}${route.path}`,
    ) ?? null
  );
}

/**
 * Variable that carries the gateway token to the agent process, per API.
 *
 * @remarks
 * Claude Code sends `ANTHROPIC_AUTH_TOKEN` as `Authorization: Bearer`; the
 * runner configures Codex's gateway provider with `env_key` naming
 * `OPENAI_API_KEY`, which it also sends as `Authorization: Bearer`. Both are
 * `AGENT_CREDENTIAL_ENV_NAMES`.
 */
export const MODEL_GATEWAY_TOKEN_ENV = {
  anthropic: 'ANTHROPIC_AUTH_TOKEN',
  openai: 'OPENAI_API_KEY',
} as const satisfies Readonly<Record<ModelGatewayApi, string>>;

/** First characters of every gateway token, so the redactor recognizes one after a restart. */
export const MODEL_GATEWAY_TOKEN_PREFIX = 'mgw_';

/** Schema of a gateway token: the prefix, then 32 random bytes in base64url. */
export const ModelGatewayTokenSchema = z
  .string()
  .regex(new RegExp(`^${MODEL_GATEWAY_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`));

/**
 * Schema of the gateway part of a sealed agent credential: the session's
 * agent reaches its model through the gateway, for this API.
 *
 * @remarks
 * The runner builds the base URL from its own server URL and
 * {@link modelGatewayBasePath}, so the agent talks to the server its runner
 * talks to. The credential's single variable is the API's
 * {@link MODEL_GATEWAY_TOKEN_ENV}, holding the gateway token. Only a runner
 * that announces the `model_gateway` capability gets one.
 */
export const ModelGatewayGrantSchema = z.object({ api: ModelGatewayApiSchema });

/** The gateway part of an agent credential. */
export type ModelGatewayGrant = z.infer<typeof ModelGatewayGrantSchema>;

/**
 * Builds the base URL of an API on the gateway, as the agent CLI takes it.
 *
 * @param serverUrl - The server's HTTP URL as the sandbox reaches it, without a trailing slash.
 * @param api - The vendor API.
 * @returns For example `http://server:3000/api/model-gateway/anthropic`.
 */
export function modelGatewayBaseUrl(serverUrl: string, api: ModelGatewayApi): string {
  return `${serverUrl.replace(/\/+$/, '')}${modelGatewayBasePath(api)}`;
}

/**
 * Largest request body the gateway relays, in bytes: the Anthropic Messages
 * API's own limit (32 MB), which a prompt with attachments can approach.
 */
export const MAX_MODEL_GATEWAY_REQUEST_BYTES = 32 * 1024 * 1024;

/**
 * Largest response body the gateway relays, streamed or not, in bytes. A
 * longer response is cut and recorded as `failed`.
 */
export const MAX_MODEL_GATEWAY_RESPONSE_BYTES = 64 * 1024 * 1024;

/** How long the gateway waits for the whole request body, in milliseconds. */
export const MODEL_GATEWAY_REQUEST_BODY_TIMEOUT_MS = 60_000;

/**
 * How long the gateway waits for the vendor's response headers, in
 * milliseconds: a request that does not stream answers only once complete,
 * and the Anthropic API takes up to ten minutes for one.
 */
export const MODEL_GATEWAY_HEADERS_TIMEOUT_MS = 10 * 60_000;

/**
 * Longest silence of the vendor in a response body, in milliseconds. The
 * Anthropic API sends `ping` events while a model thinks; OpenAI may be silent
 * for minutes while a model reasons (Codex's own idle limit is five).
 */
export const MODEL_GATEWAY_IDLE_TIMEOUT_MS = 10 * 60_000;

/** Longest request, from its first byte to the response's last, in milliseconds. */
export const MODEL_GATEWAY_MAX_DURATION_MS = 60 * 60_000;

/** Requests one session may have in flight through the gateway; more answer `too_many_requests`. */
export const MAX_MODEL_GATEWAY_REQUESTS_PER_SESSION = 32;

/**
 * Error codes of the gateway's own refusals.
 *
 * @remarks
 * - `unauthorized` (401): no token, an unknown, expired or revoked one, one
 *   of an earlier generation of its sandbox, one presented from another
 *   address than its sandbox's, one whose session ended, is stopping or left
 *   the sandbox, or one for another API. One code for all, so a caller
 *   learns nothing about other tokens.
 * - `not_found` (404): not a route the gateway relays.
 * - `payload_too_large` (413): a request body over
 *   {@link MAX_MODEL_GATEWAY_REQUEST_BYTES}.
 * - `request_timeout` (408): the request body did not arrive within
 *   {@link MODEL_GATEWAY_REQUEST_BODY_TIMEOUT_MS}.
 * - `too_many_requests` (429, `retry-after: 1`): the session already has
 *   {@link MAX_MODEL_GATEWAY_REQUESTS_PER_SESSION} requests in flight.
 * - `key_not_configured` (409): the session's user no longer has an API key
 *   for this API.
 * - `upstream_unavailable` (502): the vendor could not be reached, or its
 *   response broke off before the headers.
 * - `upstream_timeout` (504): no response headers within
 *   {@link MODEL_GATEWAY_HEADERS_TIMEOUT_MS}.
 * - `internal` (500): anything else.
 *
 * The vendor's own answers, errors included, are relayed as they are.
 */
export const MODEL_GATEWAY_ERROR_CODES = [
  'unauthorized',
  'not_found',
  'payload_too_large',
  'request_timeout',
  'too_many_requests',
  'key_not_configured',
  'upstream_unavailable',
  'upstream_timeout',
  'internal',
] as const;

/** Schema of a gateway error code. */
export const ModelGatewayErrorCodeSchema = z.enum(MODEL_GATEWAY_ERROR_CODES);

/** A gateway error code, see {@link MODEL_GATEWAY_ERROR_CODES}. */
export type ModelGatewayErrorCode = z.infer<typeof ModelGatewayErrorCodeSchema>;

/** HTTP status of each gateway error code. */
export const MODEL_GATEWAY_HTTP_STATUS: Readonly<Record<ModelGatewayErrorCode, number>> = {
  unauthorized: 401,
  not_found: 404,
  payload_too_large: 413,
  request_timeout: 408,
  too_many_requests: 429,
  key_not_configured: 409,
  upstream_unavailable: 502,
  upstream_timeout: 504,
  internal: 500,
};

/**
 * Error type of each gateway code in the Anthropic API's own vocabulary, so
 * Claude Code shows and retries a gateway refusal as it would the API's.
 */
export const MODEL_GATEWAY_ANTHROPIC_ERROR_TYPES: Readonly<Record<ModelGatewayErrorCode, string>> =
  {
    unauthorized: 'authentication_error',
    not_found: 'not_found_error',
    payload_too_large: 'request_too_large',
    request_timeout: 'timeout_error',
    too_many_requests: 'rate_limit_error',
    key_not_configured: 'permission_error',
    upstream_unavailable: 'api_error',
    upstream_timeout: 'timeout_error',
    internal: 'api_error',
  };

/**
 * Schema of a gateway refusal on an Anthropic route: the Anthropic API's
 * error shape, plus the gateway's code.
 */
export const ModelGatewayAnthropicErrorSchema = z.object({
  type: z.literal('error'),
  error: z.object({ type: z.string(), message: z.string() }),
  code: ModelGatewayErrorCodeSchema,
});

/** A gateway refusal on an Anthropic route. */
export type ModelGatewayAnthropicError = z.infer<typeof ModelGatewayAnthropicErrorSchema>;

/**
 * Schema of a gateway refusal on an OpenAI route: the OpenAI API's error
 * shape, the gateway's code in `error.code`.
 */
export const ModelGatewayOpenAiErrorSchema = z.object({
  error: z.object({
    message: z.string(),
    type: z.string(),
    code: ModelGatewayErrorCodeSchema,
    param: z.null(),
  }),
});

/** A gateway refusal on an OpenAI route. */
export type ModelGatewayOpenAiError = z.infer<typeof ModelGatewayOpenAiErrorSchema>;

/**
 * How a relayed request ended, as recorded with its usage.
 *
 * @remarks
 * `completed`: the vendor's response arrived whole (whatever its status).
 * `cancelled`: the agent's connection closed first, or its session or
 * sandbox ended. `failed`: the vendor's response broke off, timed out or
 * exceeded {@link MAX_MODEL_GATEWAY_RESPONSE_BYTES}, or never came.
 */
export const MODEL_GATEWAY_OUTCOMES = ['completed', 'cancelled', 'failed'] as const;

/** How a relayed request ended, see {@link MODEL_GATEWAY_OUTCOMES}. */
export type ModelGatewayOutcome = (typeof MODEL_GATEWAY_OUTCOMES)[number];

/**
 * Path of the API keys of one user, for an admin.
 *
 * @remarks
 * `GET` answers a {@link ModelApiKeyListSchema}. Never a key's value.
 *
 * @param userId - The user.
 * @returns For example `/api/admin/users/<id>/model-api-keys`.
 * @throws ZodError when the id is not a UUID.
 */
export function adminModelApiKeysPath(userId: string): string {
  return `/api/admin/users/${IdSchema.parse(userId)}/model-api-keys`;
}

/**
 * Path of one user's API key for one vendor API, for an admin.
 *
 * @remarks
 * `PUT` with a {@link ModelApiKeyInputSchema} body stores (or replaces) the
 * key and answers its {@link ModelApiKeySchema}; `DELETE` removes it (204).
 *
 * @param userId - The user.
 * @param api - The vendor API.
 * @returns For example `/api/admin/users/<id>/model-api-keys/anthropic`.
 * @throws ZodError when the id is not a UUID.
 */
export function adminModelApiKeyPath(userId: string, api: ModelGatewayApi): string {
  return `${adminModelApiKeysPath(userId)}/${api}`;
}

/** Longest API key accepted, in characters. */
export const MAX_MODEL_API_KEY_LENGTH = 4096;

/**
 * Schema of the body that stores an API key.
 *
 * @remarks
 * Printable ASCII without spaces, at least `MIN_SECRET_LENGTH` characters so
 * the redactor can catch it.
 */
export const ModelApiKeyInputSchema = z.object({
  apiKey: z
    .string()
    .min(MIN_SECRET_LENGTH)
    .max(MAX_MODEL_API_KEY_LENGTH)
    .regex(/^[\x21-\x7e]+$/, 'Printable ASCII without spaces'),
});

/** Body that stores an API key; `apiKey` is a secret. */
export type ModelApiKeyInput = z.infer<typeof ModelApiKeyInputSchema>;

/** Schema of a stored API key as an admin sees it: which API, since when, never the value. */
export const ModelApiKeySchema = z.object({
  api: ModelGatewayApiSchema,
  updatedAt: TimestampSchema,
});

/** A stored API key, without its value. */
export type ModelApiKey = z.infer<typeof ModelApiKeySchema>;

/** Schema of a user's stored API keys. */
export const ModelApiKeyListSchema = z.object({
  userId: IdSchema,
  keys: z.array(ModelApiKeySchema).max(MODEL_GATEWAY_APIS.length),
});

/** A user's stored API keys. */
export type ModelApiKeyList = z.infer<typeof ModelApiKeyListSchema>;

/**
 * Error codes of the API key routes.
 *
 * @remarks
 * `admin_required` (403): the login is not an admin's. `not_found` (404): no
 * such user, or no key to delete. `encryption_key_missing` (409): the server
 * has no `ORCH_ENVIRONMENT_KEY`, so it cannot store a key. `invalid_request`
 * (400): the body or the API is not valid.
 */
export const MODEL_API_KEY_ERROR_CODES = [
  'admin_required',
  'not_found',
  'encryption_key_missing',
  'invalid_request',
] as const;

/** Schema of an API key route error code. */
export const ModelApiKeyErrorCodeSchema = z.enum(MODEL_API_KEY_ERROR_CODES);

/** An API key route error code, see {@link MODEL_API_KEY_ERROR_CODES}. */
export type ModelApiKeyErrorCode = z.infer<typeof ModelApiKeyErrorCodeSchema>;

/** HTTP status of each API key route error code. */
export const MODEL_API_KEY_HTTP_STATUS: Readonly<Record<ModelApiKeyErrorCode, number>> = {
  admin_required: 403,
  not_found: 404,
  encryption_key_missing: 409,
  invalid_request: 400,
};

/** Schema of an API key route error body; the message never quotes a key. */
export const ModelApiKeyErrorSchema = z.object({
  statusCode: z.int(),
  error: z.string(),
  message: z.string(),
  code: ModelApiKeyErrorCodeSchema,
});

/** An API key route error body. */
export type ModelApiKeyError = z.infer<typeof ModelApiKeyErrorSchema>;
