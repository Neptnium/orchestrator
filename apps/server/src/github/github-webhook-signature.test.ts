import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GITHUB_SIGNATURE_HEADER, verifyWebhookSignature } from './github-webhook-signature.js';

const SECRET = 'synthetic-webhook-secret';
const BODY = '{"action":"opened","number":7,"note":"café"}';

function sign(secret: string, payload: Buffer | string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

describe('GitHub webhook signature', () => {
  it('accepts the example of the GitHub documentation', () => {
    // docs.github.com, "Validating webhook deliveries", "Testing the webhook payload validation".
    expect(
      verifyWebhookSignature(
        "It's a Secret to Everybody",
        'Hello, World!',
        'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17',
      ),
    ).toBe(true);
  });

  it('accepts a valid signature over the raw body, as text or bytes', () => {
    expect(verifyWebhookSignature(SECRET, BODY, sign(SECRET, BODY))).toBe(true);
    expect(verifyWebhookSignature(SECRET, Buffer.from(BODY, 'utf8'), sign(SECRET, BODY))).toBe(
      true,
    );
  });

  it('accepts only the lowercase form GitHub sends', () => {
    const valid = sign(SECRET, BODY);
    expect(verifyWebhookSignature(SECRET, BODY, valid.toUpperCase())).toBe(false);
    expect(verifyWebhookSignature(SECRET, BODY, `sha256=${valid.slice(7).toUpperCase()}`)).toBe(
      false,
    );
    expect(verifyWebhookSignature(SECRET, BODY, ` ${valid} `)).toBe(true);
  });

  it('refuses a signature made with another secret or over another body', () => {
    expect(verifyWebhookSignature(SECRET, BODY, sign('another-webhook-secret', BODY))).toBe(false);
    expect(verifyWebhookSignature(SECRET, `${BODY} `, sign(SECRET, BODY))).toBe(false);
    // A body that was parsed and serialised again is another body.
    const reserialised = JSON.stringify(JSON.parse(BODY), null, 1);
    expect(verifyWebhookSignature(SECRET, reserialised, sign(SECRET, BODY))).toBe(false);
  });

  it('refuses a signature that differs by a single character, wherever it is', () => {
    const valid = sign(SECRET, BODY);
    const prefix = 'sha256='.length;
    for (let index = prefix; index < valid.length; index += 1) {
      const flipped = valid[index] === '0' ? '1' : '0';
      const forged = `${valid.slice(0, index)}${flipped}${valid.slice(index + 1)}`;
      expect(verifyWebhookSignature(SECRET, BODY, forged), `position ${index}`).toBe(false);
    }
  });

  it('refuses a missing or malformed header', () => {
    const valid = sign(SECRET, BODY);
    const hex = valid.slice('sha256='.length);
    for (const header of [
      undefined,
      null,
      '',
      hex,
      `sha1=${hex.slice(0, 40)}`,
      `sha256=${hex.slice(0, 62)}`,
      `sha256=${hex}00`,
      `sha256=${'z'.repeat(64)}`,
      `sha256=${hex},sha256=${hex}`,
    ]) {
      expect(verifyWebhookSignature(SECRET, BODY, header)).toBe(false);
    }
  });

  it('refuses everything when the secret is empty', () => {
    expect(verifyWebhookSignature('', BODY, sign('', BODY))).toBe(false);
  });

  it('names the header GitHub signs with', () => {
    expect(GITHUB_SIGNATURE_HEADER).toBe('x-hub-signature-256');
  });
});
