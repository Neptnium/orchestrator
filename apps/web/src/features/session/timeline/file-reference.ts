import { isWorkspacePath, type WorkspacePath } from '@app/protocol';

/** A file in the current workspace, with an optional one-based source line. */
export interface FileReference {
  path: WorkspacePath;
  line?: number;
}

/**
 * Parses a Markdown destination as a workspace-relative file path.
 * @param target - The destination, with an optional line or line range.
 * @returns A validated path and the start line, or null for other destinations.
 */
export function parseWorkspaceFileLink(target: string): FileReference | null {
  const anchor = /#L([1-9]\d*)(?:-L[1-9]\d*)?$/.exec(target);
  const suffix = anchor ?? /:([1-9]\d*)$/.exec(target);
  const encoded = suffix === null ? target : target.slice(0, suffix.index);
  if (/[?#]/.test(encoded)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  if (decoded.startsWith('/') || /^[a-z][a-z\d+.-]*:/i.test(decoded)) return null;
  const path = decoded.replace(/^\.\//, '');
  if (path === '' || !isWorkspacePath(path)) return null;
  if (suffix === null) return { path };
  // A scheme-like bare destination only uses :line when it looks like a file.
  if (
    anchor === null &&
    decoded === path &&
    !/[/.]/.test(path) &&
    parseFileReference(target) === null
  )
    return null;
  const line = Number(suffix[1]);
  return Number.isSafeInteger(line) ? { path, line } : null;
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
