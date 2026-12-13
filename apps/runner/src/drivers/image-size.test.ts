import { describe, expect, it } from 'vitest';
import { readImageSize } from './image-size.js';

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function gif(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(13);
  bytes.write('GIF89a', 0, 'ascii');
  bytes.writeUInt16LE(width, 6);
  bytes.writeUInt16LE(height, 8);
  return bytes;
}

function jpeg(width: number, height: number, frameMarker = 0xc0): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46]);
  const frame = Buffer.alloc(11);
  frame.writeUInt16BE(0xff00 | frameMarker, 0);
  frame.writeUInt16BE(9, 2);
  frame.writeUInt8(8, 4);
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, Buffer.from([0xff]), frame]);
}

function webp(chunk: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number): Buffer {
  const bytes = Buffer.alloc(30);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(22, 4);
  bytes.write('WEBP', 8, 'ascii');
  bytes.write(chunk, 12, 'ascii');
  if (chunk === 'VP8 ') {
    bytes.set([0x9d, 0x01, 0x2a], 23);
    bytes.writeUInt16LE(width, 26);
    bytes.writeUInt16LE(height, 28);
  } else if (chunk === 'VP8L') {
    bytes[20] = 0x2f;
    bytes.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 21);
  } else {
    bytes.writeUIntLE(width - 1, 24, 3);
    bytes.writeUIntLE(height - 1, 27, 3);
  }
  return bytes;
}

describe('readImageSize', () => {
  it.each([
    ['image/png', png(8000, 1)],
    ['image/gif', gif(8000, 1)],
    ['image/jpeg', jpeg(8000, 1)],
    ['image/jpeg', jpeg(8000, 1, 0xc2)],
    ['image/webp', webp('VP8 ', 8000, 1)],
    ['image/webp', webp('VP8L', 8000, 1)],
    ['image/webp', webp('VP8X', 8000, 1)],
  ])('reads the header of %s', (mediaType, bytes) => {
    expect(readImageSize(bytes, mediaType)).toEqual({ width: 8000, height: 1 });
  });

  it('reads large dimensions of the formats that allow them', () => {
    expect(readImageSize(png(20_000, 9000), 'image/png')).toEqual({ width: 20_000, height: 9000 });
    expect(readImageSize(webp('VP8X', 16_384, 9000), 'image/webp')).toEqual({
      width: 16_384,
      height: 9000,
    });
  });

  it('skips fill bytes and segments before the JPEG frame header', () => {
    const bytes = jpeg(640, 480);
    const padded = Buffer.concat([bytes.subarray(0, 2), Buffer.from([0xff]), bytes.subarray(2)]);
    expect(readImageSize(padded, 'image/jpeg')).toEqual({ width: 640, height: 480 });
  });

  it('refuses bytes that do not match the media type or a usable header', () => {
    expect(readImageSize(png(10, 10), 'image/jpeg')).toBeNull();
    expect(readImageSize(gif(10, 10), 'image/png')).toBeNull();
    expect(readImageSize(Buffer.alloc(64, 0x41), 'image/png')).toBeNull();
    expect(readImageSize(png(10, 10).subarray(0, 20), 'image/png')).toBeNull();
    expect(readImageSize(png(0, 10), 'image/png')).toBeNull();
    expect(readImageSize(jpeg(10, 10).subarray(0, 12), 'image/jpeg')).toBeNull();
    expect(readImageSize(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2]), 'image/jpeg')).toBeNull();
    expect(readImageSize(png(10, 10), 'image/svg+xml')).toBeNull();
  });
});
