import { describe, expect, it } from 'vitest';
import type { ToolCallItem } from './items';
import {
  fileName,
  inputRepeatsPaths,
  isFilePath,
  lineCounts,
  splitPath,
  toolInputText,
  toolLabel,
  touchedPaths,
} from './labels';

type LabelInput = Parameters<typeof toolLabel>[0];

/** A completed call of a kind, without rich data. */
function call(overrides: Partial<ToolCallItem>): LabelInput & Pick<ToolCallItem, 'input'> {
  return {
    toolKind: 'other',
    title: 'Title',
    command: null,
    description: null,
    paths: [],
    files: [],
    status: 'completed',
    input: undefined,
    ...overrides,
  };
}

/** A reported path. */
const at = (path: string) => ({ path, line: null });

describe('toolLabel', () => {
  it.each<[string, Partial<ToolCallItem>, string]>([
    ['an old call: its title', { toolKind: 'execute', title: 'Run ls' }, 'Run ls'],
    ['an old edit: its title', { toolKind: 'edit', title: 'Edit a.ts' }, 'Edit a.ts'],
    ['a command', { toolKind: 'execute', command: 'sp' }, 'Ran sp'],
    ['a running command', { toolKind: 'execute', command: 'sp', status: 'running' }, 'Running sp'],
    ['a failed command', { toolKind: 'execute', command: 'sp', status: 'failed' }, 'Ran sp'],
    [
      'the first line of a script',
      { toolKind: 'execute', command: '\n  cd chal \\\n  && make\n' },
      'Ran cd chal \\',
    ],
    [
      'a description over the command',
      { toolKind: 'execute', command: 'ao session ls', description: 'Listed sessions' },
      'Listed sessions',
    ],
    ['a blank description', { toolKind: 'execute', command: 'ls', description: ' ' }, 'Ran ls'],
    ['a blank command', { toolKind: 'execute', command: '  ' }, 'Title'],
    ['a write', { toolKind: 'edit', paths: [at('/tmp/cctf-iot.zEx8/r5.md')] }, 'Wrote r5.md'],
    [
      'a write in progress',
      { toolKind: 'edit', paths: [at('r5.md')], status: 'running' },
      'Writing r5.md',
    ],
    [
      'a write known from its result',
      { toolKind: 'edit', files: [{ path: 'a/b.toml', added: 1, removed: 0 }] },
      'Wrote b.toml',
    ],
    [
      'several files',
      {
        toolKind: 'edit',
        paths: [at('a.md'), at('b.md'), at('a.md')],
        files: [{ path: 'c.md', added: 1, removed: 0 }],
      },
      'Wrote a.md and 2 more',
    ],
    ['a read', { toolKind: 'read', paths: [at('challenges/solve.py')] }, 'Read solve.py'],
    ['a delete', { toolKind: 'delete', paths: [at('tmp/x.log')] }, 'Deleted x.log'],
    [
      'a move',
      { toolKind: 'move', paths: [at('a/old.md'), at('b/new.md')] },
      'Moved old.md to new.md',
    ],
    ['a move with one path', { toolKind: 'move', paths: [at('a/old.md')] }, 'Moved old.md'],
    ['a search', { toolKind: 'search', paths: [at('a.md')], title: 'grep flag' }, 'grep flag'],
    ['a fetch', { toolKind: 'fetch', title: 'Fetch example.com' }, 'Fetch example.com'],
    ['a think', { toolKind: 'think', title: 'Thinking' }, 'Thinking'],
    ['other', { toolKind: 'other', title: 'Created branch feat/x' }, 'Created branch feat/x'],
  ])('labels %s', (_name, overrides, expected) => {
    expect(toolLabel(call(overrides))).toBe(expected);
  });
});

describe('paths', () => {
  it.each([
    ['osint/challenge.toml', 'osint/', 'challenge.toml'],
    ['/tmp/x/r5.md', '/tmp/x/', 'r5.md'],
    ['README.md', '', 'README.md'],
    ['src/lib/', 'src/', 'lib'],
    ['/', '', '/'],
  ])('splits %s', (path, dir, name) => {
    expect(splitPath(path)).toEqual({ dir, name });
    expect(fileName(path)).toBe(name);
  });

  it('lists touched paths once, reported paths first', () => {
    expect(
      touchedPaths({
        paths: [at('b.md'), at('a.md')],
        files: [
          { path: 'a.md', added: 1, removed: 0 },
          { path: 'c.md', added: 1, removed: 0 },
        ],
      }),
    ).toEqual(['b.md', 'a.md', 'c.md']);
  });
});

describe('lineCounts', () => {
  it.each<[string, ToolCallItem['files'], { added: number; removed: number } | null]>([
    ['no file', [], null],
    ['binary files only', [{ path: 'a.png', added: null, removed: null }], null],
    [
      'the sum of the counted files',
      [
        { path: 'a.md', added: 11, removed: 0 },
        { path: 'b.md', added: 1, removed: 2 },
        { path: 'c.png', added: null, removed: null },
      ],
      { added: 12, removed: 2 },
    ],
  ])('%s', (_name, files, expected) => {
    expect(lineCounts({ files })).toEqual(expected);
  });
});

describe('toolInputText', () => {
  it.each<[string, Partial<ToolCallItem>, string]>([
    ['the command', { toolKind: 'execute', command: 'ls -la', input: { command: 'ls' } }, 'ls -la'],
    ['an old shell input', { toolKind: 'execute', input: { command: 'ls' } }, 'ls'],
    ['a string input', { toolKind: 'other', input: 'raw' }, 'raw'],
    ['no input', { toolKind: 'other', input: undefined }, ''],
    [
      'the text a write wrote',
      { toolKind: 'edit', paths: [at('r5.md')], input: { file_path: 'r5.md', content: '# r5' } },
      '# r5',
    ],
    [
      'the patch an edit applied',
      { toolKind: 'edit', paths: [at('a.md')], input: { patch: '-x\n+y' } },
      '-x\n+y',
    ],
    [
      'the whole input of an edit logged before the rich timeline',
      { toolKind: 'edit', input: { file_path: 'a', old_string: 'x', new_string: 'y' } },
      '{\n  "file_path": "a",\n  "old_string": "x",\n  "new_string": "y"\n}',
    ],
    [
      'the whole input of a write logged before the rich timeline',
      { toolKind: 'edit', input: { file_path: 'r5.md', content: '# r5' } },
      '{\n  "file_path": "r5.md",\n  "content": "# r5"\n}',
    ],
    [
      'the whole input of a replacement, so the replaced text shows',
      {
        toolKind: 'edit',
        paths: [at('a')],
        input: { file_path: 'a', old_string: 'x', new_string: 'y' },
      },
      '{\n  "file_path": "a",\n  "old_string": "x",\n  "new_string": "y"\n}',
    ],
    [
      'the whole input of a deletion (empty new text)',
      {
        toolKind: 'edit',
        paths: [at('a')],
        input: { file_path: 'a', old_string: 'x', new_string: '' },
      },
      '{\n  "file_path": "a",\n  "old_string": "x",\n  "new_string": ""\n}',
    ],
    [
      'the whole input of an empty write',
      { toolKind: 'edit', paths: [at('a')], input: { file_path: 'a', content: '' } },
      '{\n  "file_path": "a",\n  "content": ""\n}',
    ],
    [
      'an edit input without text, as JSON',
      { toolKind: 'edit', input: { file_path: 'a' } },
      '{\n  "file_path": "a"\n}',
    ],
    [
      'a read input, as JSON',
      { toolKind: 'read', input: { path: 'a', limit: 3 } },
      '{\n  "path": "a",\n  "limit": 3\n}',
    ],
  ])('shows %s', (_name, overrides, expected) => {
    expect(toolInputText(call(overrides))).toBe(expected);
  });
});

describe('inputRepeatsPaths', () => {
  it.each<[string, unknown, string[], boolean]>([
    ['no input', undefined, ['a.md'], true],
    ['the path as a string', 'a.md', ['a.md'], true],
    ['only the path', { file_path: 'a.md' }, ['a.md'], true],
    ['both paths of a move', { source: 'a.md', destination: 'b.md' }, ['a.md', 'b.md'], true],
    ['a read range', { file_path: 'a.md', offset: 42, limit: 3 }, ['a.md'], false],
    ['another path', { file_path: 'b.md' }, ['a.md'], false],
    ['another string', { file_path: 'a.md', pattern: 'TODO' }, ['a.md'], false],
    ['a nested value', { file_path: 'a.md', options: { recursive: true } }, ['a.md'], false],
    ['an array', ['a.md'], ['a.md'], false],
  ])('%s: %s', (_name, input, paths, expected) => {
    expect(inputRepeatsPaths(input, paths)).toBe(expected);
  });
});

describe('isFilePath', () => {
  it.each([
    ['challenge.toml', true],
    ['README.2.md', true],
    ['osint_multi_speed-trap_qr/challenge.toml', true],
    ['src/lib/format.ts', true],
    ['./scripts/e2e.sh', true],
    ['~/code/cctf-2/solve.py', true],
    ['docs/notes.custom', true],
    ['065ae1e', false],
    ['[challenge.limits]', false],
    ['submissions = 3', false],
    ['python3 tools/gzctf.py check', false],
    ['gzctf.py check', false],
    ['origin/main', false],
    ['event.payload', false],
    ['v1.2', false],
    ['.env', false],
    ['file.', false],
    ['a.b()', false],
  ])('%s: %s', (text, expected) => {
    expect(isFilePath(text)).toBe(expected);
  });
});
