// The server's side of the agent credential sealing scheme, for the runner's
// tests: a sandbox key pair and the sealer (apps/server/src/agent-credentials/
// credential-seal.ts), checked against the protocol's test vector.
import {
  createCipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  AGENT_CREDENTIAL_SEAL_ALGORITHM,
  AGENT_CREDENTIAL_SEAL_LABEL,
  agentCredentialAad,
  type AgentCredentialVariable,
  type ModelGatewayGrant,
  type SealedAgentCredential,
} from '@app/protocol';

/** A sandbox key pair, both halves in base64 DER (PKCS#8, SPKI). */
export interface TestSandboxKey {
  privateKey: string;
  publicKey: string;
}

/** Creates a sandbox key pair, as the server does for each container. */
export function testSandboxKey(): TestSandboxKey {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  return {
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  };
}

/** Seals variables (and a gateway grant) to a sandbox's public key for one session and request. */
export function sealForTest(
  publicKey: string,
  sessionId: string,
  requestId: string,
  variables: AgentCredentialVariable[],
  modelGateway?: ModelGatewayGrant,
): SealedAgentCredential {
  const recipient = createPublicKey({
    key: Buffer.from(publicKey, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const ephemeral = generateKeyPairSync('x25519');
  const ephemeralPublic = ephemeral.publicKey.export({ format: 'der', type: 'spki' });
  const recipientPublic = recipient.export({ format: 'der', type: 'spki' });
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient });
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      shared,
      Buffer.alloc(0),
      Buffer.concat([Buffer.from(AGENT_CREDENTIAL_SEAL_LABEL), ephemeralPublic, recipientPublic]),
      32,
    ),
  );
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(agentCredentialAad(sessionId, requestId), 'utf8'));
  const ciphertext = Buffer.concat([
    cipher.update(
      JSON.stringify(modelGateway === undefined ? { variables } : { variables, modelGateway }),
      'utf8',
    ),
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

/** The protocol's known-answer test vector (test keys and a dummy value, not secrets). */
export function sealTestVector(): {
  recipientPrivateKey: string;
  sessionId: string;
  requestId: string;
  plaintext: string;
  sealed: SealedAgentCredential;
} {
  return JSON.parse(
    readFileSync(
      new URL(
        '../../../packages/protocol/test/fixtures/agent-credential-seal-v1.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as ReturnType<typeof sealTestVector>;
}
