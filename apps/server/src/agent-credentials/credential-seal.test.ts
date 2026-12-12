import { createPrivateKey, randomUUID } from 'node:crypto';
import {
  agentCredentialAad,
  AgentCredentialPayloadSchema,
  SealedAgentCredentialSchema,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { openAgentCredential, sealTestVector } from '../../test/open-agent-credential.js';
import { createSandboxCredentialKey, sealAgentCredential } from './credential-seal.js';

const VECTOR = sealTestVector();
// A dummy value: real credentials are never used in tests.
const PAYLOAD = {
  variables: [{ name: 'CLAUDE_CODE_OAUTH_TOKEN' as const, value: `dummy-${randomUUID()}` }],
};

describe('agent credential sealing', () => {
  it('matches the protocol test vector', () => {
    const sealed = sealAgentCredential(
      VECTOR.recipientPublicKey,
      AgentCredentialPayloadSchema.parse(JSON.parse(VECTOR.plaintext)),
      agentCredentialAad(VECTOR.sessionId, VECTOR.requestId),
      {
        ephemeralPrivateKey: createPrivateKey({
          key: Buffer.from(VECTOR.ephemeralPrivateKey, 'base64'),
          format: 'der',
          type: 'pkcs8',
        }),
        nonce: Buffer.from(VECTOR.sealed.nonce, 'base64'),
      },
    );
    expect(sealed).toEqual(VECTOR.sealed);
  });

  it('seals to a new sandbox key that only its private half opens, for one request', () => {
    const key = createSandboxCredentialKey();
    const aad = agentCredentialAad(randomUUID(), randomUUID());
    const sealed = SealedAgentCredentialSchema.parse(
      sealAgentCredential(key.publicKey, PAYLOAD, aad),
    );
    expect(JSON.stringify(sealed)).not.toContain(PAYLOAD.variables[0]?.value);
    expect(JSON.parse(openAgentCredential(key.privateKey, sealed, aad))).toEqual(PAYLOAD);
    // Another sandbox's key, another request, a changed byte: refused.
    expect(() =>
      openAgentCredential(createSandboxCredentialKey().privateKey, sealed, aad),
    ).toThrow();
    expect(() =>
      openAgentCredential(key.privateKey, sealed, agentCredentialAad(randomUUID(), randomUUID())),
    ).toThrow();
    const flipped = Buffer.from(sealed.ciphertext, 'base64');
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    expect(() =>
      openAgentCredential(
        key.privateKey,
        { ...sealed, ciphertext: flipped.toString('base64') },
        aad,
      ),
    ).toThrow();
    // A fresh ephemeral key and nonce each time.
    const again = sealAgentCredential(key.publicKey, PAYLOAD, aad);
    expect(again.ephemeralPublicKey).not.toBe(sealed.ephemeralPublicKey);
    expect(again.nonce).not.toBe(sealed.nonce);
  });

  it('refuses a public key that is not X25519', () => {
    expect(() =>
      sealAgentCredential(
        // A valid Ed25519 public key: the wrong curve.
        'MCowBQYDK2VwAyEAamjOE15vJ0Jdrxp/OULsRKLugFuKJNgy1QjdeskSYVs=',
        PAYLOAD,
        'aad',
      ),
    ).toThrow(/X25519/);
  });
});
