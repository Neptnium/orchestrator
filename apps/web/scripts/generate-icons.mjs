// Generates the PWA icons in public/icons as PNG files, with no dependency
// other than Node's zlib. Run with `pnpm --filter @app/web icons` after
// changing the glyph or the colors, and commit the result.
//
// The glyph is name-agnostic on purpose (an orbit: a ring, a center dot and a
// satellite) so renaming the project does not require new icons.
import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';

const OUT_DIR = new URL('../public/icons/', import.meta.url);

const BACKGROUND = [24, 24, 27]; // zinc-900, same as the manifest background
const FOREGROUND = [250, 250, 250]; // zinc-50
const ACCENT = [56, 189, 248]; // sky-400

/** Samples per pixel side; 4 gives 16 samples per pixel for smooth edges. */
const SUPERSAMPLING = 4;

/**
 * Builds one PNG chunk: length, type, data, CRC of type and data.
 *
 * @param {string} type - Four-letter chunk type.
 * @param {Buffer} data - Chunk data.
 * @returns {Buffer} The encoded chunk.
 */
function chunk(type, data) {
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([length, typeAndData, crc]);
}

/**
 * Encodes RGBA pixels as a PNG file (8-bit, color type 6, no filtering).
 *
 * @param {number} size - Width and height in pixels.
 * @param {Uint8Array} rgba - Pixels, row by row, 4 bytes each.
 * @returns {Buffer} The PNG file.
 */
function encodePng(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.writeUInt8(8, 8); // bit depth
  header.writeUInt8(6, 9); // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    const offset = y * (size * 4 + 1);
    rows[offset] = 0; // filter: none
    rows.set(rgba.subarray(y * size * 4, (y + 1) * size * 4), offset + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Tells whether a point lies inside a rounded square covering the unit square.
 *
 * @param {number} x - Abscissa in [0, 1].
 * @param {number} y - Ordinate in [0, 1].
 * @param {number} radius - Corner radius, relative to the side.
 * @returns {boolean} True inside.
 */
function inRoundedSquare(x, y, radius) {
  const dx = Math.max(radius - x, x - (1 - radius), 0);
  const dy = Math.max(radius - y, y - (1 - radius), 0);
  return dx * dx + dy * dy <= radius * radius;
}

/**
 * Returns the color of the glyph at a point, or null where it is transparent.
 *
 * @param {number} x - Abscissa in [0, 1].
 * @param {number} y - Ordinate in [0, 1].
 * @param {{ cornerRadius: number, scale: number }} options - Background corner
 *   radius (0 for a full square) and glyph scale.
 * @returns {number[] | null} RGB color.
 */
function colorAt(x, y, { cornerRadius, scale }) {
  if (!inRoundedSquare(x, y, cornerRadius)) return null;
  const cx = (x - 0.5) / scale;
  const cy = (y - 0.5) / scale;
  const distance = Math.hypot(cx, cy);
  const satX = 0.27 * Math.cos(-Math.PI / 4);
  const satY = 0.27 * Math.sin(-Math.PI / 4);
  const satDistance = Math.hypot(cx - satX, cy - satY);
  if (satDistance <= 0.065) return ACCENT;
  if (satDistance <= 0.11) return BACKGROUND;
  if (distance >= 0.24 && distance <= 0.3) return FOREGROUND;
  if (distance <= 0.1) return FOREGROUND;
  return BACKGROUND;
}

/**
 * Renders the icon with supersampling.
 *
 * @param {number} size - Width and height in pixels.
 * @param {{ cornerRadius: number, scale: number }} options - See {@link colorAt}.
 * @returns {Uint8Array} RGBA pixels.
 */
function render(size, options) {
  const pixels = new Uint8Array(size * size * 4);
  const samples = SUPERSAMPLING * SUPERSAMPLING;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let covered = 0;
      for (let sy = 0; sy < SUPERSAMPLING; sy++) {
        for (let sx = 0; sx < SUPERSAMPLING; sx++) {
          const color = colorAt(
            (px + (sx + 0.5) / SUPERSAMPLING) / size,
            (py + (sy + 0.5) / SUPERSAMPLING) / size,
            options,
          );
          if (color === null) continue;
          r += color[0];
          g += color[1];
          b += color[2];
          covered++;
        }
      }
      const i = (py * size + px) * 4;
      if (covered > 0) {
        pixels[i] = Math.round(r / covered);
        pixels[i + 1] = Math.round(g / covered);
        pixels[i + 2] = Math.round(b / covered);
      }
      pixels[i + 3] = Math.round((covered / samples) * 255);
    }
  }
  return pixels;
}

const ICONS = [
  // "any" purpose icons: rounded square on a transparent background.
  { file: 'icon-192.png', size: 192, cornerRadius: 0.22, scale: 1 },
  { file: 'icon-512.png', size: 512, cornerRadius: 0.22, scale: 1 },
  // Maskable: full bleed, glyph inside the 80% safe zone.
  { file: 'maskable-512.png', size: 512, cornerRadius: 0, scale: 0.85 },
  // iOS rounds the corners itself and ignores transparency.
  { file: 'apple-touch-icon.png', size: 180, cornerRadius: 0, scale: 0.95 },
  { file: 'favicon-32.png', size: 32, cornerRadius: 0.22, scale: 1.1 },
];

mkdirSync(OUT_DIR, { recursive: true });
for (const icon of ICONS) {
  const png = encodePng(icon.size, render(icon.size, icon));
  writeFileSync(new URL(icon.file, OUT_DIR), png);
  console.log(`wrote ${icon.file} (${icon.size}x${icon.size}, ${png.length} bytes)`);
}
