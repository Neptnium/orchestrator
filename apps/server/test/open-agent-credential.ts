// The runner's side of the agent credential sealing scheme, for the server's
// tests: opens what `sealAgentCredential` produced, as a sandbox would with
// its private key (apps/runner/src/environment/agent-credential.ts).
import { readFileSync } from 'node:fs';
import {
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
} from 'node:crypto';
import { AGENT_CREDENTIAL_SEAL_LABEL, type SealedAgentCredential } from '@app/protocol';

/** The protocol's known-answer test vector (test keys and a dummy value, not secrets). */
export interface SealTestVector {
  recipientPrivateKey: string;
  recipientPublicKey: string;
  ephemeralPrivateKey: string;
  sessionId: string;
  requestId: string;
  plaintext: string;
  sealed: SealedAgentCredential;
}

/** Reads the protocol's known-answer test vector. */
export function sealTestVector(): SealTestVector {
  return JSON.parse(
    readFileSync(
      new URL(
        '../../../packages/protocol/test/fixtures/agent-credential-seal-v1.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as SealTestVector;
}

/**
 * Opens a sealed agent credential with a sandbox's private key.
 *
 * @param privateKey - X25519 private key, PKCS#8 DER in base64.
 * @param sealed - The sealed credential.
 * @param aad - The additional authenticated data it was sealed with.
 * @returns The plaintext JSON.
 * @throws Error when the key, the data or the tag does not match.
 */
export function openAgentCredential(
  privateKey: string,
  sealed: SealedAgentCredential,
  aad: string,
): string {
  const recipient = createPrivateKey({
    key: Buffer.from(privateKey, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const ephemeralPublic = Buffer.from(sealed.ephemeralPublicKey, 'base64');
  const ephemeral = createPublicKey({ key: ephemeralPublic, format: 'der', type: 'spki' });
  const recipientPublic = createPublicKey(recipient).export({ format: 'der', type: 'spki' });
  const shared = diffieHellman({ privateKey: recipient, publicKey: ephemeral });
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      shared,
      Buffer.alloc(0),
      Buffer.concat([Buffer.from(AGENT_CREDENTIAL_SEAL_LABEL), ephemeralPublic, recipientPublic]),
      32,
    ),
  );
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.nonce, 'base64'));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(sealed.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}
