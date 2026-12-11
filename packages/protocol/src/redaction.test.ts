import { describe, expect, it } from 'vitest';
import { REDACTED, SecretRedactor } from './index.js';

describe('F07: SecretRedactor', () => {
  it('replaces every known secret value in text', () => {
    const redactor = new SecretRedactor();
    redactor.add('synthetic-secret-value-1');
    redactor.add('another-synthetic-secret');
    expect(
      redactor.redact(
        'a synthetic-secret-value-1 b another-synthetic-secret c synthetic-secret-value-1',
      ),
    ).toBe(`a ${REDACTED} b ${REDACTED} c ${REDACTED}`);
  });

  it('ignores values too short to be secrets, and empty input', () => {
    const redactor = new SecretRedactor();
    redactor.add('short');
    redactor.add('');
    redactor.add(undefined);
    expect(redactor.redact('short text')).toBe('short text');
  });

  it('redacts deeply inside objects and arrays without changing other values', () => {
    const redactor = new SecretRedactor();
    redactor.add('synthetic-secret-value-2');
    const value = {
      text: 'token=synthetic-secret-value-2',
      nested: [{ output: 'synthetic-secret-value-2' }, 3, null, true],
      untouched: 'fine',
    };
    expect(redactor.redactDeep(value)).toEqual({
      text: `token=${REDACTED}`,
      nested: [{ output: REDACTED }, 3, null, true],
      untouched: 'fine',
    });
    expect(value.text).toBe('token=synthetic-secret-value-2');
  });

  it('prefers the longest value when secrets overlap', () => {
    const redactor = new SecretRedactor();
    redactor.add('synthetic-secret');
    redactor.add('synthetic-secret-longer');
    expect(redactor.redact('x synthetic-secret-longer y')).toBe(`x ${REDACTED} y`);
  });

  it('redacts a secret inside JSON text, where quotes and backslashes are escaped', () => {
    const redactor = new SecretRedactor();
    const secret = 'pa"ss\\word-with-escapes';
    redactor.add(secret);
    const json = JSON.stringify({ msg: `login failed for ${secret}` });
    const redacted = redactor.redact(json);
    expect(redacted).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(JSON.parse(redacted)).toEqual({ msg: 'login failed for [redacted]' });
  });

  it('also replaces a trailing start of a secret in text that is still arriving', () => {
    const redactor = new SecretRedactor();
    redactor.add('synthetic-secret-value-1234');
    expect(redactor.redactPartialTail('key synthetic-secr')).toBe('key [redacted]');
    expect(redactor.redactPartialTail('key synthetic-secret-value-1234 ok')).toBe(
      'key [redacted] ok',
    );
    expect(redactor.redactPartialTail('nothing here')).toBe('nothing here');
  });
});
