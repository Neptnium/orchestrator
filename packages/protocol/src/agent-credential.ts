import { z } from 'zod';
import { IdSchema, MIN_SECRET_LENGTH } from './common.js';
import { MODEL_GATEWAY_TOKEN_ENV, ModelGatewayGrantSchema } from './model-gateway.js';
import type { SECRET_ENV_NAMES } from './redaction.js';
import { RUNNER_AUTH_ERROR_CODES, RUNNER_AUTH_HTTP_STATUS } from './runner-tokens.js';

/*
 * The agent credential: what an agent CLI needs to reach its model (the
 * Claude subscription token, or a model gateway token), delivered by the server to the runner
 * when the runner starts the agent, and by the runner to the agent process
 * only. It crosses the network sealed to a key of the sandbox
 * ({@link SealedAgentCredentialSchema}), so the plain `ws://`/`http://`
 * runner channel never carries it in clear. No other schema of the protocol
 * has a field for it: not an event, a runner command or a WebSocket frame.
 * See docs/protocol.md, "Agent credential".
 */

/**
 * Variables an agent credential may set in the agent process's environment.
 *
 * @remarks
 * Every name is one of `SECRET_ENV_NAMES`. The runner filters inherited
 * credentials and passes the sealed values to the agent process.
 * `GEMINI_API_KEY` can also name an independent project variable. Gemini CLI
 * always uses the account value from the sealed credential.
 * The runner builds the base URL from the model gateway grant
 * (`ModelGatewayGrantSchema`).
 */
export const AGENT_CREDENTIAL_ENV_NAMES = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
] as const satisfies readonly (typeof SECRET_ENV_NAMES)[number][];

/** Schema of a variable name an agent credential may set. */
export const AgentCredentialEnvNameSchema = z.enum(AGENT_CREDENTIAL_ENV_NAMES);

/** A variable name an agent credential may set, see {@link AGENT_CREDENTIAL_ENV_NAMES}. */
export type AgentCredentialEnvName = z.infer<typeof AgentCredentialEnvNameSchema>;

/** Longest value of an agent credential variable, in characters. */
export const MAX_AGENT_CREDENTIAL_VALUE_LENGTH = 16 * 1024;

/**
 * Schema of one variable of an agent credential.
 *
 * @remarks
 * The value has at least `MIN_SECRET_LENGTH` characters: a shorter one could
 * not be redacted, so it is never handed out.
 */
export const AgentCredentialVariableSchema = z.object({
  name: AgentCredentialEnvNameSchema,
  value: z
    .string()
    .min(MIN_SECRET_LENGTH)
    .max(MAX_AGENT_CREDENTIAL_VALUE_LENGTH)
    .refine((value) => !value.includes('\0'), 'Value must not contain a NUL character'),
});

/** One variable of an agent credential. The `value` is a secret. */
export type AgentCredentialVariable = z.infer<typeof AgentCredentialVariableSchema>;

/**
 * Schema of what a sealed agent credential holds once opened (JSON): the
 * variables to set in the agent process's environment, each name at most
 * once, and whether the agent reaches its model through the server's model
 * gateway.
 *
 * @remarks
 * With `modelGateway`, the only variable is the gateway token in the API's
 * `MODEL_GATEWAY_TOKEN_ENV`, and the runner points the CLI at the gateway
 * (docs/protocol.md, "Model gateway"). A runner that does not know the field
 * would send the token to the vendor instead, so the server only sends it
 * to one that announces `model_gateway`.
 */
export const AgentCredentialPayloadSchema = z
  .object({
    variables: z
      .array(AgentCredentialVariableSchema)
      .min(1)
      .max(AGENT_CREDENTIAL_ENV_NAMES.length)
      .refine(
        (variables) => new Set(variables.map(({ name }) => name)).size === variables.length,
        'Each variable appears once',
      ),
    modelGateway: ModelGatewayGrantSchema.optional(),
  })
  .refine(
    ({ variables, modelGateway }) =>
      modelGateway === undefined ||
      (variables.length === 1 && variables[0]?.name === MODEL_GATEWAY_TOKEN_ENV[modelGateway.api]),
    'A model gateway credential holds the gateway token only',
  );

/** The opened agent credential. Every `value` is a secret. */
export type AgentCredentialPayload = z.infer<typeof AgentCredentialPayloadSchema>;

/**
 * Environment variable of a sandbox's container holding its agent credential
 * key: an X25519 private key, PKCS#8 DER in base64.
 *
 * @remarks
 * Created by the server for each container it creates, never stored (the
 * server keeps the public key only). The runner reads it at start and
 * removes it from its own environment; it is one of `SECRET_ENV_NAMES`.
 */
export const AGENT_CREDENTIAL_KEY_ENV = 'ORCH_AGENT_CREDENTIAL_KEY';

/** Identifier of the sealing scheme of {@link SealedAgentCredentialSchema}. */
export const AGENT_CREDENTIAL_SEAL_ALGORITHM = 'X25519-HKDF-SHA256-A256GCM';

/**
 * Label of the sealing scheme: first bytes of the HKDF `info` (followed by
 * the ephemeral and the sandbox public keys, SPKI DER) and of the
 * additional authenticated data ({@link agentCredentialAad}).
 */
export const AGENT_CREDENTIAL_SEAL_LABEL = 'agent-credential/v1';

/** Largest sealed plaintext, in bytes: every variable at its longest, JSON-escaped. */
export const MAX_SEALED_AGENT_CREDENTIAL_BYTES = 512 * 1024;

/**
 * Additional authenticated data of a sealed agent credential: binds it to
 * one session and one request, so a sealed answer captured on the network
 * cannot be replayed to another request.
 *
 * @param sessionId - Session whose agent starts.
 * @param requestId - The request's correlation id.
 * @returns The text authenticated with the ciphertext (UTF-8).
 */
export function agentCredentialAad(sessionId: string, requestId: string): string {
  return `${AGENT_CREDENTIAL_SEAL_LABEL}\n${sessionId}\n${requestId}`;
}

/**
 * Schema of an agent credential sealed to the sandbox's key.
 *
 * @remarks
 * ECIES over X25519: the server creates an ephemeral X25519 key pair, derives
 * a shared secret with the sandbox's public key, expands it with
 * HKDF-SHA256 (empty salt; `info` = {@link AGENT_CREDENTIAL_SEAL_LABEL} then
 * the ephemeral then the sandbox public key, both SPKI DER) into a 256-bit
 * key, and encrypts the {@link AgentCredentialPayloadSchema} JSON with
 * AES-256-GCM (a random 96-bit nonce, {@link agentCredentialAad} as
 * additional data). Only the holder of the sandbox's private key, which never
 * crosses the network, can open it; a changed byte fails the tag.
 */
export const SealedAgentCredentialSchema = z.object({
  algorithm: z.literal(AGENT_CREDENTIAL_SEAL_ALGORITHM),
  /** The ephemeral X25519 public key, SPKI DER in base64. */
  ephemeralPublicKey: z.base64().max(128),
  /** 12 bytes, base64. */
  nonce: z.base64().length(16),
  /** The encrypted payload, base64. */
  ciphertext: z
    .base64()
    .min(4)
    .max(Math.ceil(MAX_SEALED_AGENT_CREDENTIAL_BYTES / 3) * 4),
  /** The 16-byte GCM tag, base64. */
  tag: z.base64().length(24),
});

/** An agent credential sealed to a sandbox's key. */
export type SealedAgentCredential = z.infer<typeof SealedAgentCredentialSchema>;

/**
 * Path of the agent credential route of runners, relative to the server's
 * URL (`ORCH_SERVER_URL`).
 *
 * @remarks
 * `POST` with `Authorization: Bearer <runner token>` and an
 * {@link AgentCredentialRequestSchema} body; answered with an
 * {@link AgentCredentialResponseSchema} and `Cache-Control: no-store`.
 *
 * @param sessionId - Session whose agent the runner starts.
 * @returns The path, for example `/api/runner/sessions/<id>/agent-credential`.
 * @throws ZodError when the id is not a UUID.
 */
export function runnerAgentCredentialPath(sessionId: string): string {
  return `/api/runner/sessions/${IdSchema.parse(sessionId)}/agent-credential`;
}

/** Schema of the body a runner sends to {@link runnerAgentCredentialPath}. */
export const AgentCredentialRequestSchema = z.object({
  /** Correlation id chosen by the runner; echoed in the answer, and the only thing either side logs. */
  requestId: IdSchema,
});

/** Body of the runner's agent credential request. */
export type AgentCredentialRequest = z.infer<typeof AgentCredentialRequestSchema>;

/**
 * Schema of the answer of {@link runnerAgentCredentialPath}: the credential
 * sealed to the sandbox's key, or null.
 *
 * @remarks
 * Null is a valid answer: the session's driver needs no credential from the
 * server (Codex logs in from inside the sandbox, the fake driver needs
 * none). The answer never holds a value in clear.
 */
export const AgentCredentialResponseSchema = z.object({
  /** The request's correlation id. */
  requestId: IdSchema,
  sealed: SealedAgentCredentialSchema.nullable(),
});

/** The answer a runner receives; only the sandbox's private key opens `sealed`. */
export type AgentCredentialResponse = z.infer<typeof AgentCredentialResponseSchema>;

/**
 * Error codes of the agent credential route.
 *
 * @remarks
 * The runner token codes (`RUNNER_AUTH_ERROR_CODES`): `unauthorized`
 * (missing or invalid token), `token_superseded` (issued for an earlier
 * generation of the sandbox) and `insufficient_scope` (the token lacks
 * `agent_credential`). `not_found`: no such
 * session, or it is not attached to the token's sandbox (one code for both).
 * `session_closed`: the session ended, is stopping, or has a detach queued
 * (Cleanup may still run; it gets no credential). `not_configured`: the session's
 * driver needs a credential the server does not have (for `claude-code`,
 * `CLAUDE_CODE_OAUTH_TOKEN` is not set); the runner does not ask again.
 * `no_sandbox_key`: the sandbox has no agent credential key (its container
 * was created by an older server), so nothing can be sealed to it; a
 * restarted session gets a new container with one. `internal`: anything
 * else; the runner may ask again.
 */
export const AGENT_CREDENTIAL_ERROR_CODES = [
  ...RUNNER_AUTH_ERROR_CODES,
  'not_found',
  'session_closed',
  'not_configured',
  'no_sandbox_key',
  'internal',
] as const;

/** Schema of an agent credential error code. */
export const AgentCredentialErrorCodeSchema = z.enum(AGENT_CREDENTIAL_ERROR_CODES);

/** An agent credential error code, see {@link AGENT_CREDENTIAL_ERROR_CODES}. */
export type AgentCredentialErrorCode = z.infer<typeof AgentCredentialErrorCodeSchema>;

/** HTTP status of each agent credential error code. */
export const AGENT_CREDENTIAL_HTTP_STATUS: Readonly<Record<AgentCredentialErrorCode, number>> = {
  ...RUNNER_AUTH_HTTP_STATUS,
  not_found: 404,
  session_closed: 410,
  not_configured: 409,
  no_sandbox_key: 409,
  internal: 500,
};

/**
 * How long a runner waits for the agent credential, in milliseconds. It then
 * tries again, at most {@link MAX_AGENT_CREDENTIAL_ATTEMPTS} times, within
 * the agent's startup deadline.
 */
export const AGENT_CREDENTIAL_TIMEOUT_MS = 10_000;

/**
 * Requests a runner makes for the agent credential before it gives up and
 * writes a fatal `agent.error` (`agent_credential_unavailable`). Only
 * `internal`, another status without a code, or no answer at all is asked
 * again; any other error code ends the attempts at once.
 */
export const MAX_AGENT_CREDENTIAL_ATTEMPTS = 3;
