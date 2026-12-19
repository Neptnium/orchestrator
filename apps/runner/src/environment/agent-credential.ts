import {
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  type KeyObject,
  randomUUID,
} from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AGENT_CREDENTIAL_SEAL_LABEL,
  AGENT_CREDENTIAL_TIMEOUT_MS,
  AGENT_HOME_ENV,
  SHARED_AGENT_HOME_FILE_ENV,
  agentCredentialAad,
  AgentCredentialErrorSchema,
  type AgentCredentialPayload,
  AgentCredentialPayloadSchema,
  AgentCredentialResponseSchema,
  MAX_AGENT_CREDENTIAL_ATTEMPTS,
  MAX_SEALED_AGENT_CREDENTIAL_BYTES,
  type ModelGatewayGrant,
  runnerAgentCredentialPath,
  type SealedAgentCredential,
} from '@app/protocol';
import { secrets } from '../secrets.js';
import { type EnvironmentEndpoint, isMissingRoute, readResponse } from './project-environment.js';

/** Largest JSON response: the sealed payload in base64, and the envelope. */
const MAX_RESPONSE_BYTES = Math.ceil(MAX_SEALED_AGENT_CREDENTIAL_BYTES / 3) * 4 + 16 * 1024;

/**
 * Reads the sandbox's agent credential key (`ORCH_AGENT_CREDENTIAL_KEY`).
 *
 * @param text - X25519 private key, PKCS#8 DER in base64.
 * @returns The key.
 * @throws Error when it is not an X25519 private key.
 */
export function parseAgentCredentialKey(text: string): KeyObject {
  const key = createPrivateKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'pkcs8' });
  if (key.asymmetricKeyType !== 'x25519') throw new Error('Not an X25519 private key');
  return key;
}

/**
 * Opens an agent credential sealed to this sandbox's key.
 *
 * @remarks
 * The scheme of `SealedAgentCredentialSchema` (docs/protocol.md, "Agent
 * credential"): X25519 between the sandbox's private key and the ephemeral
 * public key, HKDF-SHA256 (empty salt, `info` = the label, the ephemeral
 * then the sandbox public key in SPKI DER), AES-256-GCM with `aad`.
 *
 * @param key - The sandbox's X25519 private key.
 * @param sealed - The sealed credential.
 * @param aad - What it must have been sealed with (`agentCredentialAad`).
 * @returns The variables, checked against the protocol.
 * @throws Error when the key, the additional data or a byte does not match,
 *   or the payload is not a credential.
 */
export function openAgentCredential(
  key: KeyObject,
  sealed: SealedAgentCredential,
  aad: string,
): AgentCredentialPayload {
  const ephemeralPublic = Buffer.from(sealed.ephemeralPublicKey, 'base64');
  const ephemeral = createPublicKey({ key: ephemeralPublic, format: 'der', type: 'spki' });
  if (ephemeral.asymmetricKeyType !== 'x25519') throw new Error('Not an X25519 public key');
  const ownPublic = createPublicKey(key).export({ format: 'der', type: 'spki' });
  const shared = diffieHellman({ privateKey: key, publicKey: ephemeral });
  const secret = Buffer.from(
    hkdfSync(
      'sha256',
      shared,
      Buffer.alloc(0),
      Buffer.concat([Buffer.from(AGENT_CREDENTIAL_SEAL_LABEL), ephemeralPublic, ownPublic]),
      32,
    ),
  );
  const decipher = createDecipheriv('aes-256-gcm', secret, Buffer.from(sealed.nonce, 'base64'));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(sealed.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
  return AgentCredentialPayloadSchema.parse(JSON.parse(plaintext));
}

/** Delay before the first retry, doubled for subsequent retries. */
const INITIAL_RETRY_DELAY_MS = 1_000;

/**
 * What the runner got when it asked for the agent credential.
 *
 * @remarks
 * `variables` are secrets: the runner hands them to the agent process and
 * to nothing else. `modelGateway` says the only variable is a model gateway
 * token, and for which API: the driver points its CLI at the gateway. A
 * failure carries the fatal `agent.error` code and a message for the user
 * that quotes no value.
 */
export type AgentCredentialOutcome =
  | {
      ok: true;
      variables: Readonly<Record<string, string>>;
      modelGateway: ModelGatewayGrant | null;
    }
  | {
      ok: false;
      code: 'agent_credential_missing' | 'agent_credential_unavailable';
      message: string;
    };

/**
 * Asks the server for the credential of a session's agent, just before the
 * runner starts it.
 *
 * @remarks
 * docs/protocol.md, "Agent credential". The answer is sealed to the
 * sandbox's key, so it crosses the plain runner channel encrypted; once
 * opened it stays in memory: it is never written to the session's store, a
 * file, a log line or an event, and the runner asks again at every agent
 * start (a runner restart included). Each value is registered with the
 * redactor as soon as it is opened. A server older than the route (its
 * default 404) gives no credential. An error code other than `internal`
 * ends the attempts at once; `internal`, a status without a code, an answer
 * that does not open or parse, or no answer is asked again.
 *
 * @param endpoint - Server URL and runner bearer token.
 * @param sessionId - Session whose agent starts.
 * @param key - The sandbox's agent credential key; null in a container
 *   created by an older server, which can then get no credential.
 * @param signal - Aborted by the startup deadline, detach or runner shutdown.
 * @returns The variables for the agent process, the reason there are none,
 *   or null when `signal` aborted the attempts.
 */
export async function fetchAgentCredential(
  endpoint: EnvironmentEndpoint,
  sessionId: string,
  key: KeyObject | null,
  signal: AbortSignal,
): Promise<AgentCredentialOutcome | null> {
  const path = runnerAgentCredentialPath(sessionId);
  for (let attempt = 0; attempt < MAX_AGENT_CREDENTIAL_ATTEMPTS && !signal.aborted; attempt++) {
    try {
      if (attempt > 0) {
        await delay(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1), undefined, { signal });
        signal.throwIfAborted();
      }
      const requestId = randomUUID();
      const response = await fetch(`${endpoint.serverUrl}${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${endpoint.runnerToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ requestId }),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(AGENT_CREDENTIAL_TIMEOUT_MS)]),
      });
      const body = await readResponse(response, MAX_RESPONSE_BYTES);
      signal.throwIfAborted();

      if (response.status === 200) {
        const parsed = AgentCredentialResponseSchema.safeParse(body);
        if (!parsed.success || parsed.data.requestId !== requestId) continue;
        const { sealed } = parsed.data;
        if (sealed === null) return { ok: true, variables: {}, modelGateway: null };
        if (key === null) {
          return {
            ok: false,
            code: 'agent_credential_unavailable',
            message: 'This sandbox has no key to open the agent credential; restart the session',
          };
        }
        // Throws (and is asked again) when it does not open: another key, a changed byte.
        const { variables, modelGateway } = openAgentCredential(
          key,
          sealed,
          agentCredentialAad(sessionId, requestId),
        );
        // Before anything else can see them.
        for (const { value } of variables) secrets.add(value);
        return {
          ok: true,
          variables: Object.fromEntries(variables.map(({ name, value }) => [name, value])),
          modelGateway: modelGateway ?? null,
        };
      }
      const refusal = AgentCredentialErrorSchema.safeParse(body);
      if (refusal.success && refusal.data.code !== 'internal') {
        const { code, message } = refusal.data;
        return code === 'not_configured'
          ? { ok: false, code: 'agent_credential_missing', message }
          : {
              ok: false,
              code: 'agent_credential_unavailable',
              message: `The server refused the agent credential (${code}): ${message}`,
            };
      }
      if (response.status === 404 && isMissingRoute(body, path)) {
        return { ok: true, variables: {}, modelGateway: null };
      }
    } catch {
      // A transport or JSON error can include the response. Keep it in memory.
    }
  }
  if (signal.aborted) return null;
  return {
    ok: false,
    code: 'agent_credential_unavailable',
    message: 'Could not get the agent credential from the server',
  };
}

/**
 * Updates the runner's private copy of a shared CLI login before reopening the driver.
 * The volume remains read-only and the disposable copy is replaced atomically.
 * @param destination - Private CLI home selected at runner startup.
 * @param env - Runner environment naming the shared volume and credential file.
 * @throws Error if the configured shared credential cannot be copied safely.
 */
export async function refreshSharedAgentHome(
  destination: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const volume = env[AGENT_HOME_ENV];
  const file = env[SHARED_AGENT_HOME_FILE_ENV];
  if (destination === undefined || volume === undefined || file === undefined) return;
  if (file !== '.credentials.json' && file !== 'auth.json')
    throw new Error('Unsupported shared sign-in credential file');
  const bytes = Buffer.alloc(1024 * 1024 + 1);
  try {
    const source = await open(
      join(volume, file),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let length = 0;
    try {
      if (!(await source.stat()).isFile())
        throw new Error('Invalid shared sign-in credential file');
      while (length < bytes.length) {
        const { bytesRead } = await source.read(bytes, length, bytes.length - length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
    } finally {
      await source.close();
    }
    if (length === 0 || length === bytes.length)
      throw new Error('Invalid shared sign-in credential size');
    const staging = await mkdtemp(join(destination, '.sign-in-'));
    try {
      const updated = join(staging, file);
      await writeFile(updated, bytes.subarray(0, length), { mode: 0o600 });
      await rename(updated, join(destination, file));
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } finally {
    bytes.fill(0);
  }
}
