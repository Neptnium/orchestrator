import { createPrivateKey, type KeyObject } from 'node:crypto';

/**
 * Normalises a PEM private key read from an environment variable or a file.
 *
 * @remarks
 * An environment file often holds the key on one line with literal `\n`
 * sequences; they become real newlines. Line endings are unified and the
 * text ends with exactly one newline.
 *
 * @param value - The key as configured.
 * @returns The PEM text with real newlines.
 */
export function normalizePrivateKeyPem(value: string): string {
  const text = value.replaceAll('\\r', '').replaceAll('\\n', '\n').replaceAll('\r', '');
  return `${text.trim()}\n`;
}

/**
 * Parses the private key of a GitHub App.
 *
 * @remarks
 * Accepts what GitHub generates (PKCS#1, `BEGIN RSA PRIVATE KEY`) and PKCS#8.
 * The error never contains key material: the parser's own error is dropped.
 *
 * @param pem - PEM text, see {@link normalizePrivateKeyPem}.
 * @returns The key, ready to sign.
 * @throws Error when the text is not an unencrypted PEM RSA private key.
 */
export function parseAppPrivateKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    throw new Error('not an unencrypted PEM private key');
  }
  if (key.asymmetricKeyType !== 'rsa') {
    throw new Error('not an RSA key (a GitHub App signs with RS256)');
  }
  return key;
}

/**
 * Returns the values to register for redaction for a PEM private key.
 *
 * @remarks
 * The whole text, plus every line of its base64 body: a key that leaks
 * reformatted (joined on one line, JSON-escaped, truncated to a few lines)
 * is then still removed line by line.
 *
 * @param pem - PEM text.
 * @returns The whole text followed by its body lines.
 */
export function privateKeySecretParts(pem: string): string[] {
  const lines = pem
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('-----'));
  return [pem, pem.trim(), ...lines];
}
