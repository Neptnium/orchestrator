import type { WorkspaceGitState } from '@app/protocol';
import type { StatusTone } from '../../../../ui/tone';

/*
 * How files look in the panel (V2WorkerFiles.html): Markdown files get a
 * blue "M↓", other known kinds a 7px dot in a status hue (git files red,
 * YAML pink, TOML violet ...), the rest the file icon. Git states are one
 * mono letter in a hue.
 */

/** The leading glyph of a file row. */
export type FileGlyph = { kind: 'markdown' } | { kind: 'dot'; tone: StatusTone } | { kind: 'icon' };

/**
 * Dot hue by lower-case extension. A `Map`, so a name ending in
 * `.__proto__` or `.constructor` finds nothing instead of an inherited property.
 */
const DOT_TONES: ReadonlyMap<string, StatusTone> = new Map<string, StatusTone>([
  ['yaml', 'pink'],
  ['yml', 'pink'],
  ['toml', 'violet'],
  ['ini', 'violet'],
  ['cfg', 'violet'],
  ['conf', 'violet'],
  ['env', 'violet'],
  ['json', 'orange'],
  ['jsonc', 'orange'],
  ['lock', 'orange'],
  ['py', 'green'],
  ['sh', 'green'],
  ['bash', 'green'],
  ['js', 'green'],
  ['mjs', 'green'],
  ['cjs', 'green'],
  ['ts', 'green'],
  ['tsx', 'green'],
  ['jsx', 'green'],
  ['go', 'green'],
  ['rs', 'green'],
  ['c', 'green'],
  ['h', 'green'],
  ['cpp', 'green'],
  ['java', 'green'],
  ['rb', 'green'],
  ['lua', 'green'],
  ['txt', 'idle'],
  ['log', 'idle'],
  ['csv', 'idle'],
]);

/** Extensions of Markdown files. */
const MARKDOWN = new Set(['md', 'markdown', 'mdx']);

/**
 * The lower-case extension of a file name.
 *
 * @param name - File name.
 * @returns The text after the last dot, or `''` (a leading dot alone does not count).
 */
export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

/**
 * Chooses the glyph of a file row.
 *
 * @param name - File name.
 * @returns Markdown mark, coloured dot or plain icon.
 */
export function fileGlyph(name: string): FileGlyph {
  const extension = extensionOf(name);
  if (MARKDOWN.has(extension)) return { kind: 'markdown' };
  if (name.startsWith('.git')) return { kind: 'dot', tone: 'red' };
  if (name === 'Dockerfile' || name === 'Makefile') return { kind: 'dot', tone: 'blue' };
  const tone = DOT_TONES.get(extension);
  return tone === undefined ? { kind: 'icon' } : { kind: 'dot', tone };
}

/** Readable kind by lower-case extension, for binary files (a `Map`, see {@link DOT_TONES}). */
const BINARY_KINDS: ReadonlyMap<string, string> = new Map([
  ['png', 'PNG image'],
  ['jpg', 'JPEG image'],
  ['jpeg', 'JPEG image'],
  ['gif', 'GIF image'],
  ['webp', 'WebP image'],
  ['ico', 'Icon'],
  ['pdf', 'PDF document'],
  ['zip', 'ZIP archive'],
  ['gz', 'Gzip archive'],
  ['tgz', 'Gzip archive'],
  ['tar', 'Tar archive'],
  ['7z', '7-Zip archive'],
  ['pcap', 'Packet capture'],
  ['pcapng', 'Packet capture'],
  ['sqlite', 'SQLite database'],
  ['db', 'Database'],
  ['wav', 'WAV audio'],
  ['mp3', 'MP3 audio'],
  ['flac', 'FLAC audio'],
  ['mp4', 'MP4 video'],
  ['bin', 'Binary data'],
  ['elf', 'ELF executable'],
  ['so', 'Shared library'],
  ['pyc', 'Python bytecode'],
  ['sal', 'Logic analyser capture'],
  ['woff2', 'Web font'],
]);

/**
 * Names the kind of a binary file from its name.
 *
 * @param name - File name.
 * @returns "PNG image", "ZIP archive" ..., or "Binary file".
 */
export function binaryKindLabel(name: string): string {
  const extension = extensionOf(name);
  return (
    BINARY_KINDS.get(extension) ??
    (extension === '' ? 'Binary file' : `${extension.toUpperCase()} file`)
  );
}

/** Units of {@link formatBytes}, after bytes. */
const UNITS = ['KB', 'MB', 'GB', 'TB'];

/**
 * Formats a size in bytes (binary multiples, as file managers do).
 *
 * @param bytes - Size.
 * @returns "512 B", "1.8 MB", "12 KB": one decimal below 10, none above.
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const shown = value < 10 ? value.toFixed(1).replace(/\.0$/, '') : String(Math.round(value));
  return `${shown} ${UNITS[unit] ?? ''}`;
}

/**
 * Counts the UTF-8 bytes of a text (how much of a truncated file is shown).
 *
 * @param text - Text.
 * @returns Its length in UTF-8.
 */
export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The mark of a git state: a mono letter, its hue and what it means. */
export interface GitMark {
  /** One letter: M, U, C. */
  letter: string;
  /** Hue of the letter. */
  tone: StatusTone;
  /** What the letter means (tooltip and accessible name). */
  label: string;
}

/**
 * The mark drawn after a changed file's name (V2WorkerFiles.html: orange M,
 * green U). Clean, ignored and unknown states have none (ignored entries are
 * dimmed instead).
 *
 * @param state - The entry's git state.
 * @returns The mark, or null.
 */
export function gitMark(state: WorkspaceGitState | null): GitMark | null {
  switch (state) {
    case 'modified':
      return { letter: 'M', tone: 'orange', label: 'Modified' };
    case 'new':
      return { letter: 'U', tone: 'green', label: 'New' };
    case 'conflicted':
      return { letter: 'C', tone: 'red', label: 'Conflicted' };
    default:
      return null;
  }
}
