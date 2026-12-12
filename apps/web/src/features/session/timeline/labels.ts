import type { ToolKind } from '@app/protocol';
import { formatToolInput } from '../../../lib/format';
import type { ToolCallItem } from './items';

/*
 * Text of the collapsed lines and blocks of tool calls (docs/protocol.md,
 * "Tool call labels"). Pure, so the rules are unit tested.
 */

/** Verb of the kinds labelled after their file or command: while running, then done. */
const VERBS: Partial<Record<ToolKind, readonly [running: string, done: string]>> = {
  execute: ['Running', 'Ran'],
  edit: ['Writing', 'Wrote'],
  read: ['Reading', 'Read'],
  delete: ['Deleting', 'Deleted'],
  move: ['Moving', 'Moved'],
};

/**
 * Splits a path into its folder part (with the trailing slash) and its name.
 *
 * @param path - A path, relative or absolute.
 * @returns `{ dir: 'osint/', name: 'challenge.toml' }`; `dir` is empty for a bare name.
 */
export function splitPath(path: string): { dir: string; name: string } {
  const trimmed = path.length > 1 ? path.replace(/\/+$/, '') : path;
  const slash = trimmed.lastIndexOf('/');
  if (slash < 0 || slash === trimmed.length - 1) return { dir: '', name: trimmed };
  return { dir: trimmed.slice(0, slash + 1), name: trimmed.slice(slash + 1) };
}

/**
 * The last segment of a path ("r5.md" for "/tmp/cctf-iot.zEx8/r5.md").
 *
 * @param path - A path.
 * @returns Its name.
 */
export function fileName(path: string): string {
  return splitPath(path).name;
}

/**
 * The first line of a command, for a one-line label.
 *
 * @param command - Shell command, possibly on several lines.
 * @returns Its first non-blank line, trimmed.
 */
function firstLine(command: string): string {
  return (
    command
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line !== '') ?? ''
  );
}

/**
 * The files a call touches, without duplicates: reported paths first, then
 * the files of its result.
 *
 * @param call - The tool call.
 * @returns Paths in order.
 */
export function touchedPaths(call: Pick<ToolCallItem, 'paths' | 'files'>): string[] {
  return [...new Set([...call.paths.map((entry) => entry.path), ...call.files.map((f) => f.path)])];
}

/**
 * The collapsed line's text of a tool call: "Ran sp", "Wrote r5.md",
 * "Read solve.py", the agent's description of a command, else the title.
 *
 * @remarks
 * A running call reads "Running sp", "Writing r5.md". Without a command,
 * description or path (calls logged before the rich timeline) the label is
 * the title, as before.
 *
 * @param call - The tool call.
 * @returns The label.
 */
export function toolLabel(
  call: Pick<
    ToolCallItem,
    'toolKind' | 'title' | 'command' | 'description' | 'paths' | 'files' | 'status'
  >,
): string {
  const verbs = VERBS[call.toolKind];
  if (verbs === undefined) return call.title;
  const verb = call.status === 'running' ? verbs[0] : verbs[1];
  if (call.toolKind === 'execute') {
    if (call.description !== null && call.description.trim() !== '') return call.description;
    const command = call.command === null ? '' : firstLine(call.command);
    return command === '' ? call.title : `${verb} ${command}`;
  }
  const paths = touchedPaths(call);
  const [first, second] = paths;
  if (first === undefined) return call.title;
  if (call.toolKind === 'move' && second !== undefined) {
    return `${verb} ${fileName(first)} to ${fileName(second)}`;
  }
  const more = paths.length > 1 ? ` and ${paths.length - 1} more` : '';
  return `${verb} ${fileName(first)}${more}`;
}

/**
 * Lines a call wrote, summed over its files.
 *
 * @param call - The tool call.
 * @returns Added and removed lines, or null when no file reported a count.
 */
export function lineCounts(
  call: Pick<ToolCallItem, 'files'>,
): { added: number; removed: number } | null {
  const counted = call.files.filter((file) => file.added !== null || file.removed !== null);
  if (counted.length === 0) return null;
  return {
    added: counted.reduce((sum, file) => sum + (file.added ?? 0), 0),
    removed: counted.reduce((sum, file) => sum + (file.removed ?? 0), 0),
  };
}

/**
 * Input fields of an edit whose text says by itself what the edit did: the
 * whole content of a written file, or a patch. A replacement's new text
 * (`new_string`, `newText`) does not: without the replaced text it hides
 * what changed, so such an edit shows its whole input.
 */
const SELF_CONTAINED_EDIT_FIELDS = ['content', 'patch', 'diff'] as const;

/**
 * The text the command block shows above the output: the command of an
 * execution; for an edit whose files are known (they head the block), the
 * file content or patch it wrote, when its input carries a non-empty one;
 * otherwise the whole input, formatted.
 *
 * @remarks
 * Calls logged before the rich timeline (no command, no paths) always show
 * their whole input, as before.
 *
 * @param call - The tool call.
 * @returns Display text; empty when there is nothing to show.
 */
export function toolInputText(
  call: Pick<ToolCallItem, 'toolKind' | 'command' | 'input' | 'paths' | 'files'>,
): string {
  if (call.command !== null && call.command !== '') return call.command;
  const { input } = call;
  if (
    call.toolKind === 'edit' &&
    typeof input === 'object' &&
    input !== null &&
    touchedPaths(call).length > 0
  ) {
    const record = input as Record<string, unknown>;
    for (const field of SELF_CONTAINED_EDIT_FIELDS) {
      const value = record[field];
      if (typeof value === 'string' && value !== '') return value;
    }
  }
  return formatToolInput(input);
}

/**
 * Tells whether a tool input says nothing beyond the paths its file rows
 * show (`{ file_path }`, a move's two paths), so the block can leave it out.
 * Anything else (a read range, a pattern, a nested option) keeps the input.
 *
 * @param input - The call's input.
 * @param paths - The paths shown in the file rows.
 * @returns True when the input is empty, one of the paths, or an object
 *   whose every value is one of them.
 */
export function inputRepeatsPaths(input: unknown, paths: readonly string[]): boolean {
  if (input === undefined || input === null) return true;
  if (typeof input === 'string') return paths.includes(input);
  if (typeof input !== 'object' || Array.isArray(input)) return false;
  return Object.values(input).every((value) => typeof value === 'string' && paths.includes(value));
}

/** File extensions an inline code span may end with to be drawn as a file chip. */
const FILE_EXTENSIONS = new Set(
  (
    'md mdx txt toml yaml yml json jsonc lock ini cfg conf env xml csv tsv gpx kml ' +
    'ts tsx js jsx mjs cjs py rb go rs c h cc cpp hpp java kt swift sh bash zsh fish ' +
    'sql html css scss vue svelte php lua pl r ipynb dockerfile tf hcl proto graphql ' +
    'png jpg jpeg gif svg webp pdf zip gz tar wasm bin hex pcap log'
  ).split(' '),
);

/**
 * Tells whether an inline code span names a file, to draw it as a file chip
 * (`challenge.toml`, `src/lib/format.ts`) rather than a code chip
 * (`submissions = 3`, `065ae1e`, `origin/main`).
 *
 * @param text - Content of the code span.
 * @returns True for a path without spaces whose name has a known file
 *   extension, or any extension when the path has a folder.
 */
export function isFilePath(text: string): boolean {
  if (!/^[\w.~@+-]+(?:\/[\w.@+-]+)*$/.test(text)) return false;
  const name = fileName(text);
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return false;
  const extension = name.slice(dot + 1);
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(extension)) return false;
  return FILE_EXTENSIONS.has(extension.toLowerCase()) || text.includes('/');
}
