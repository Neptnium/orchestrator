/** Maximum avatar upload body size in bytes. */
export const MAX_AVATAR_BYTES = 1024 * 1024;

/**
 * Builds the same-origin URL for an account's current avatar version.
 * @param version - Server-generated version UUID.
 * @returns Session-authenticated avatar URL.
 */
export function profileAvatarUrl(version: string): string {
  return `/api/auth/me/avatar?v=${version}`;
}

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpegSignature = Buffer.from([0xff, 0xd8, 0xff]);

/**
 * Identifies an accepted image format from its signature.
 * @param data - Uploaded image bytes.
 * @returns Safe image media type, or null for unsupported bytes.
 */
export function avatarMediaType(data: Buffer): string | null {
  if (data.subarray(0, 8).equals(pngSignature) && data.toString('ascii', 12, 16) === 'IHDR') {
    return 'image/png';
  }
  if (data.subarray(0, 3).equals(jpegSignature)) return 'image/jpeg';
  if (
    data.toString('latin1', 0, 4) === 'RIFF' &&
    data.toString('latin1', 8, 12) === 'WEBP' &&
    ['VP8 ', 'VP8L', 'VP8X'].includes(data.toString('latin1', 12, 16))
  ) {
    return 'image/webp';
  }
  return null;
}
