import {
  createCipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
} from 'node:crypto';
import {
  AGENT_CREDENTIAL_SEAL_ALGORITHM,
  AGENT_CREDENTIAL_SEAL_LABEL,
  type AgentCredentialPayload,
  type SealedAgentCredential,
} from '@app/protocol';

/** A sandbox's agent credential key pair, both halves in base64 DER. */
export interface SandboxCredentialKey {
  /** X25519 private key, PKCS#8: goes into the container's environment only, never stored. */
  privateKey: string;
  /** X25519 public key, SPKI: stored on the sandbox row. */
  publicKey: string;
}

/**
 * Creates the agent credential key of a new sandbox container.
 *
 * @returns A fresh X25519 key pair.
 */
export function createSandboxCredentialKey(): SandboxCredentialKey {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  return {
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  };
}

/** A fixed ephemeral key and nonce: only for the protocol's known-answer test. */
export interface SealTestInputs {
  /** Ephemeral X25519 private key. */
  ephemeralPrivateKey: KeyObject;
  /** 12-byte GCM nonce. */
  nonce: Buffer;
}

/**
 * Seals an agent credential to a sandbox's public key.
 *
 * @remarks
 * The scheme of `SealedAgentCredentialSchema` (docs/protocol.md, "Agent
 * credential"): X25519 with a fresh ephemeral key, HKDF-SHA256 (empty salt,
 * `info` = the label, the ephemeral then the sandbox public key in SPKI DER)
 * into an AES-256-GCM key, a random nonce, and `aad` authenticated with the
 * ciphertext. Only the sandbox's private key opens the result.
 *
 * @param sandboxPublicKey - The sandbox's X25519 public key, SPKI DER in base64.
 * @param payload - The variables to seal.
 * @param aad - Additional authenticated data (`agentCredentialAad`).
 * @param fixed - Fixed ephemeral key and nonce, for the known-answer test only.
 * @returns The sealed credential.
 * @throws Error when the public key is not an X25519 key.
 */
export function sealAgentCredential(
  sandboxPublicKey: string,
  payload: AgentCredentialPayload,
  aad: string,
  fixed?: SealTestInputs,
): SealedAgentCredential {
  const recipient = createPublicKey({
    key: Buffer.from(sandboxPublicKey, 'base64'),
    format: 'der',
    type: 'spki',
  });
  if (recipient.asymmetricKeyType !== 'x25519') throw new Error('Not an X25519 public key');
  const ephemeral = fixed?.ephemeralPrivateKey ?? generateKeyPairSync('x25519').privateKey;
  const ephemeralPublic = createPublicKey(ephemeral).export({ format: 'der', type: 'spki' });
  const recipientPublic = recipient.export({ format: 'der', type: 'spki' });
  const shared = diffieHellman({ privateKey: ephemeral, publicKey: recipient });
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      shared,
      Buffer.alloc(0),
      Buffer.concat([Buffer.from(AGENT_CREDENTIAL_SEAL_LABEL), ephemeralPublic, recipientPublic]),
      32,
    ),
  );
  const nonce = fixed?.nonce ?? randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), 'utf8'),
    cipher.final(),
  ]);
  return {
    algorithm: AGENT_CREDENTIAL_SEAL_ALGORITHM,
    ephemeralPublicKey: ephemeralPublic.toString('base64'),
    nonce: nonce.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}
