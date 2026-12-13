/*
 * Pixel dimensions of the image formats Claude accepts inline (PNG, JPEG,
 * GIF, WebP), read from their headers without decoding. The Claude driver
 * links images it cannot measure or that exceed the API's dimension limit
 * instead of embedding them.
 */

/** Width and height of an image, in pixels. */
export interface ImageSize {
  /** Width in pixels. */
  readonly width: number;
  /** Height in pixels. */
  readonly height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Reads the dimensions of an image from its header.
 *
 * @remarks
 * The bytes must be in the format of the media type: a PNG labelled
 * `image/jpeg` gives null, as the API would refuse it. Only the header is
 * parsed; a truncated or corrupt image body is not detected.
 *
 * @param bytes - The whole file.
 * @param mediaType - `image/png`, `image/jpeg`, `image/gif` or `image/webp`.
 * @returns The dimensions, or null when the format is another one or the
 *   header cannot be read.
 */
export function readImageSize(bytes: Uint8Array, mediaType: string): ImageSize | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (mediaType) {
    case 'image/png':
      return pngSize(bytes, view);
    case 'image/jpeg':
      return jpegSize(view);
    case 'image/gif':
      return gifSize(bytes, view);
    case 'image/webp':
      return webpSize(bytes, view);
    default:
      return null;
  }
}

function ascii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset + text.length > bytes.length) return false;
  for (let index = 0; index < text.length; index++) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function measured(width: number, height: number): ImageSize | null {
  return width > 0 && height > 0 ? { width, height } : null;
}

function pngSize(bytes: Uint8Array, view: DataView): ImageSize | null {
  // Signature, then the IHDR chunk: length, type, width, height (big-endian).
  if (bytes.length < 24 || PNG_SIGNATURE.some((byte, index) => bytes[index] !== byte)) return null;
  if (!ascii(bytes, 12, 'IHDR')) return null;
  return measured(view.getUint32(16), view.getUint32(20));
}

function gifSize(bytes: Uint8Array, view: DataView): ImageSize | null {
  // Logical screen descriptor after the 6-byte signature (little-endian).
  if (bytes.length < 10 || !(ascii(bytes, 0, 'GIF87a') || ascii(bytes, 0, 'GIF89a'))) return null;
  return measured(view.getUint16(6, true), view.getUint16(8, true));
}

function jpegSize(view: DataView): ImageSize | null {
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return null;
  let offset = 2;
  while (offset + 4 <= view.byteLength) {
    if (view.getUint8(offset) !== 0xff) return null;
    const marker = view.getUint8(offset + 1);
    // Fill bytes before a marker.
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    // Markers without a length: TEM and RST0-7.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    // End of image or start of scan before any frame header.
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = view.getUint16(offset + 2);
    if (length < 2) return null;
    // Start of frame (SOF0-15, except DHT, JPG and DAC): precision, height, width.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 9 > view.byteLength) return null;
      return measured(view.getUint16(offset + 7), view.getUint16(offset + 5));
    }
    offset += 2 + length;
  }
  return null;
}

function webpSize(bytes: Uint8Array, view: DataView): ImageSize | null {
  if (bytes.length < 30 || !ascii(bytes, 0, 'RIFF') || !ascii(bytes, 8, 'WEBP')) return null;
  // Lossy: frame tag, start code, then 14-bit width and height (little-endian).
  if (ascii(bytes, 12, 'VP8 ')) {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    return measured(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
  }
  // Lossless: signature, then width - 1 and height - 1 on 14 bits each.
  if (ascii(bytes, 12, 'VP8L')) {
    if (bytes[20] !== 0x2f) return null;
    const bits = view.getUint32(21, true);
    return measured((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  // Extended: canvas width - 1 and height - 1 on 24 bits each.
  if (ascii(bytes, 12, 'VP8X')) {
    const width = view.getUint16(24, true) + (view.getUint8(26) << 16) + 1;
    const height = view.getUint16(27, true) + (view.getUint8(29) << 16) + 1;
    return measured(width, height);
  }
  return null;
}
