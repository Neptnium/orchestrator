import { isWorkspacePath, type WorkspacePath } from '@app/protocol';

/** A file in the current workspace, with an optional one-based source line. */
export interface FileReference {
  path: WorkspacePath;
  line?: number;
}

const KNOWN_NAMES = new Set([
  'README',
  'LICENSE',
  'COPYING',
  'CHANGELOG',
  'Dockerfile',
  'Containerfile',
  'Makefile',
  'Gemfile',
  'Rakefile',
  'Procfile',
  '.gitignore',
  '.gitattributes',
  '.dockerignore',
  '.editorconfig',
]);

const ROOT_EXTENSIONS = new Set(
  (
    'md mdx txt toml yaml yml json jsonc lock ini cfg conf env xml csv tsv gpx kml ' +
    'ts tsx js jsx mjs cjs mts cts py rb go rs c h cc cpp hpp java kt swift sh bash zsh fish ' +
    'sql html css scss vue svelte php lua pl r ipynb dockerfile tf hcl proto graphql ' +
    'png jpg jpeg gif svg webp pdf zip gz tar wasm bin hex pcap log diff patch'
  ).split(' '),
);

/**
 * Recognizes conservative, relative workspace file references in inline code.
 * @param text - The exact inline code text.
 * @returns A validated path and optional line, or null for ordinary code.
 */
export function parseFileReference(text: string): FileReference | null {
  const match = /^(?:\.\/)?([\w.@+-]+(?:\/[\w.@+-]+)*)(?::([1-9]\d*))?$/.exec(text);
  const path = match?.[1];
  if (path === undefined || !isWorkspacePath(path)) return null;
  const name = path.slice(path.lastIndexOf('/') + 1);
  const ext = /\.([a-z][a-z\d]*)$/i.exec(name)?.[1]?.toLowerCase();
  const known = KNOWN_NAMES.has(name) || /^\.env(?:\.[\w-]+)*$/.test(name);
  if (!known && (ext === undefined || (!path.includes('/') && !ROOT_EXTENSIONS.has(ext))))
    return null;

  if (match?.[2] === undefined) return { path };
  const line = Number(match[2]);
  return Number.isSafeInteger(line) ? { path, line } : null;
}
