import { describe, expect, it } from 'vitest';
import {
  FORBIDDEN_WORKSPACE_SEGMENTS,
  isWorkspacePath,
  isWorkspaceSegment,
  joinWorkspacePath,
  MAX_WORKSPACE_NAME_LENGTH,
  MAX_WORKSPACE_PATH_LENGTH,
  MAX_WORKSPACE_READ_BYTES,
  parentWorkspacePath,
  parseRunnerMessage,
  parseServerMessage,
  toWorkspacePath,
  WORKSPACE_ERROR_CODES,
  WORKSPACE_ERROR_HTTP_STATUS,
  WorkspaceApiErrorSchema,
  WorkspaceEntryNameSchema,
  WorkspaceEntryPathSchema,
  WorkspaceFileQuerySchema,
  WorkspaceFileSchema,
  WorkspaceGitSummarySchema,
  WorkspaceListingSchema,
  WorkspacePathSchema,
  WorkspaceRequestSchema,
  WorkspaceResponseSchema,
  WorkspaceRpcResultSchema,
  WorkspaceTreeQuerySchema,
  WorkspaceReviewRepositoriesSchema,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const ID2 = '3b4f6a1d-0000-4000-8000-000000000001';

describe('workspace path segments', () => {
  it.each([
    ['README.md', true],
    ['.github', true],
    ['.gitignore', true],
    ['.git.bak', true],
    ['a b', true],
    ['é', true],
    ['x'.repeat(MAX_WORKSPACE_NAME_LENGTH), true],
    ['x'.repeat(MAX_WORKSPACE_NAME_LENGTH + 1), false],
    ['', false],
    ['.', false],
    ['..', false],
    ['.git', false],
    ['a/b', false],
    ['a\\b', false],
    ['a\0b', false],
  ])('%j is a segment: %s', (segment, valid) => {
    expect(isWorkspaceSegment(segment)).toBe(valid);
    expect(WorkspaceEntryNameSchema.safeParse(segment).success).toBe(valid);
  });

  it('forbids exactly ., .. and .git', () => {
    expect(FORBIDDEN_WORKSPACE_SEGMENTS).toEqual(['.', '..', '.git']);
  });
});

describe('workspace paths', () => {
  const long = `${'a/'.repeat(MAX_WORKSPACE_PATH_LENGTH / 2 - 1)}ab`;
  it.each([
    ['', true],
    ['README.md', true],
    ['src/index.ts', true],
    ['challenges/osint_multi_speed-trap_qr/challenge.toml', true],
    ['.github/workflows/ci.yml', true],
    [long, true],
    [`${long}c`, false],
    ['/etc/passwd', false],
    ['/', false],
    ['src/', false],
    ['src//index.ts', false],
    ['./src', false],
    ['src/./index.ts', false],
    ['..', false],
    ['../outside', false],
    ['src/../../outside', false],
    ['src/..', false],
    ['.git/config', false],
    ['sub/.git/config', false],
    ['C:\\Windows', false],
    ['src\\..\\x', false],
    ['a\0b', false],
  ])('%j is a workspace path: %s', (path, valid) => {
    expect(isWorkspacePath(path)).toBe(valid);
    expect(WorkspacePathSchema.safeParse(path).success).toBe(valid);
    expect(WorkspaceEntryPathSchema.safeParse(path).success).toBe(valid && path !== '');
  });

  it('rejects non-strings', () => {
    expect(WorkspacePathSchema.safeParse(null).success).toBe(false);
    expect(WorkspacePathSchema.safeParse(['a']).success).toBe(false);
  });
});

describe('toWorkspacePath', () => {
  const workdir = '/data/workspace/repo';
  it.each([
    ['/data/workspace/repo', ''],
    ['/data/workspace/repo/', ''],
    ['/data/workspace/repo/src/a.ts', 'src/a.ts'],
    ['/data/workspace/repo//src/./a.ts', 'src/a.ts'],
    ['src/a.ts', 'src/a.ts'],
    ['./src/a.ts', 'src/a.ts'],
    ['src/dir/', 'src/dir'],
    ['.', ''],
    ['', ''],
    ['/data/workspace/repository/a.ts', null],
    ['/data/workspace', null],
    ['/tmp/cctf-iot.zEx8/r5.md', null],
    ['../other/a.ts', null],
    ['/data/workspace/repo/../other/a.ts', null],
    ['src/../a.ts', null],
    ['.git/config', null],
    ['/data/workspace/repo/.git/HEAD', null],
    ['src\\a.ts', null],
  ])('%j gives %j', (path, expected) => {
    expect(toWorkspacePath(path, workdir)).toBe(expected);
  });

  it('accepts a workdir with a trailing slash, and refuses a relative or empty one for absolute paths', () => {
    expect(toWorkspacePath('/w/a', '/w/')).toBe('a');
    expect(toWorkspacePath('/w/a', 'w')).toBeNull();
    expect(toWorkspacePath('/w/a', '')).toBeNull();
    expect(toWorkspacePath('/', '/')).toBeNull();
    expect(toWorkspacePath('a', '')).toBe('a');
  });
});

describe('joinWorkspacePath and parentWorkspacePath', () => {
  it.each([
    ['', 'README.md', 'README.md'],
    ['src', 'index.ts', 'src/index.ts'],
    ['a/b', 'c', 'a/b/c'],
  ])('join(%j, %j) = %j and back', (directory, name, joined) => {
    expect(joinWorkspacePath(directory, name)).toBe(joined);
    expect(parentWorkspacePath(joined)).toBe(directory);
  });

  it.each([
    ['', '..'],
    ['', '.git'],
    ['', 'a/b'],
    ['', ''],
    ['../x', 'a'],
    ['/abs', 'a'],
  ])('join(%j, %j) throws', (directory, name) => {
    expect(() => joinWorkspacePath(directory, name)).toThrow();
  });

  it('throws when the joined path would be too long', () => {
    const directory = 'a'.repeat(200).concat('/b'.repeat(1945));
    expect(isWorkspacePath(directory)).toBe(true);
    expect(() => joinWorkspacePath(directory, 'c'.repeat(200))).toThrow();
  });

  it('gives no parent for the root', () => {
    expect(parentWorkspacePath('')).toBeNull();
  });
});

const listing = {
  path: 'challenges',
  entries: [
    { name: 'iot_easy', type: 'directory', size: null, git: 'modified' },
    { name: 'IDEAS.md', type: 'file', size: 812, git: 'new' },
    { name: 'link', type: 'symlink', size: null, git: null },
  ],
  truncated: false,
};
const textFile = {
  path: 'README.md',
  size: 20,
  kind: 'text',
  content: '# cctf-2',
  truncated: true,
  git: 'clean',
};
const binaryFile = {
  path: 'img.png',
  size: 2048,
  kind: 'binary',
  content: null,
  truncated: false,
  git: null,
};
const summary = {
  isRepository: true,
  branch: 'ao/challenge-ideas/root',
  headCommit: '065ae1e',
  upstream: 'origin/ao/challenge-ideas/root',
  ahead: 1,
  behind: 0,
  changes: { modified: 1, new: 1, deleted: 0, conflicted: 0 },
  changedFiles: 2,
};
const noRepository = {
  isRepository: false,
  branch: null,
  headCommit: null,
  upstream: null,
  ahead: null,
  behind: null,
  changes: { modified: 0, new: 0, deleted: 0, conflicted: 0 },
  changedFiles: 0,
};

describe('workspace response bodies', () => {
  it('accept valid listings, files and summaries unchanged', () => {
    expect(WorkspaceListingSchema.parse(listing)).toEqual(listing);
    expect(WorkspaceFileSchema.parse(textFile)).toEqual(textFile);
    expect(WorkspaceFileSchema.parse(binaryFile)).toEqual(binaryFile);
    expect(WorkspaceGitSummarySchema.parse(summary)).toEqual(summary);
    expect(WorkspaceGitSummarySchema.parse(noRepository)).toEqual(noRepository);
  });

  it.each([
    [
      'an entry name with a slash',
      { ...listing, entries: [{ ...listing.entries[0], name: 'a/b' }] },
    ],
    ['a .git entry', { ...listing, entries: [{ ...listing.entries[0], name: '.git' }] }],
    ['an unknown entry type', { ...listing, entries: [{ ...listing.entries[0], type: 'pipe' }] }],
    ['an unknown git state', { ...listing, entries: [{ ...listing.entries[0], git: 'staged' }] }],
    ['a negative size', { ...listing, entries: [{ ...listing.entries[1], size: -1 }] }],
    ['an escaping path', { ...listing, path: '../x' }],
    ['too many entries', { ...listing, entries: Array(1001).fill(listing.entries[1]) }],
    ['no truncated flag', { path: '', entries: [] }],
  ])('reject a listing with %s', (_, value) => {
    expect(WorkspaceListingSchema.safeParse(value).success).toBe(false);
  });

  it.each([
    ['text without content', { ...textFile, content: null }],
    ['binary with content', { ...binaryFile, content: 'x' }],
    ['binary marked truncated', { ...binaryFile, truncated: true }],
    ['the root as path', { ...textFile, path: '' }],
    ['an unknown kind', { ...textFile, kind: 'image' }],
  ])('reject a file read with %s', (_, value) => {
    expect(WorkspaceFileSchema.safeParse(value).success).toBe(false);
  });

  it.each([
    ['a wrong total', { ...summary, changedFiles: 3 }],
    ['a negative count', { ...summary, changes: { ...summary.changes, deleted: -1 } }],
    ['a negative ahead', { ...summary, ahead: -1 }],
    ['a missing field', { ...summary, upstream: undefined }],
  ])('reject a git summary with %s', (_, value) => {
    expect(WorkspaceGitSummarySchema.safeParse(value).success).toBe(false);
  });
});

describe('workspace REST queries', () => {
  it('default the tree path to the root', () => {
    expect(WorkspaceTreeQuerySchema.parse({})).toEqual({ path: '' });
    expect(WorkspaceTreeQuerySchema.parse({ path: 'src' })).toEqual({ path: 'src' });
    expect(WorkspaceTreeQuerySchema.safeParse({ path: '../x' }).success).toBe(false);
  });

  it('default and coerce maxBytes, and require a file path', () => {
    expect(WorkspaceFileQuerySchema.parse({ path: 'a' })).toEqual({
      path: 'a',
      maxBytes: MAX_WORKSPACE_READ_BYTES,
    });
    expect(WorkspaceFileQuerySchema.parse({ path: 'a', maxBytes: '4096' })).toEqual({
      path: 'a',
      maxBytes: 4096,
    });
    for (const maxBytes of ['0', '-1', '1.5', 'x', '', String(MAX_WORKSPACE_READ_BYTES + 1)]) {
      expect(WorkspaceFileQuerySchema.safeParse({ path: 'a', maxBytes }).success).toBe(false);
    }
    expect(WorkspaceFileQuerySchema.safeParse({}).success).toBe(false);
    expect(WorkspaceFileQuerySchema.safeParse({ path: '' }).success).toBe(false);
    expect(WorkspaceFileQuerySchema.safeParse({ path: '/etc/passwd' }).success).toBe(false);
  });
});

describe('workspace RPC messages', () => {
  it('carry every request operation from the server', () => {
    for (const request of [
      { op: 'list', path: '' },
      { op: 'read', path: 'README.md', maxBytes: 1024 },
      { op: 'git_summary' },
    ]) {
      const message = { type: 'workspace.request', requestId: ID, sessionId: ID2, request };
      expect(parseServerMessage(JSON.stringify(message))).toEqual(message);
    }
  });

  it.each([
    ['an unknown op', { op: 'write', path: 'a' }],
    ['an escaping list path', { op: 'list', path: '../' }],
    ['an absolute read path', { op: 'read', path: '/etc/passwd', maxBytes: 1 }],
    ['a read of the root', { op: 'read', path: '', maxBytes: 1 }],
    ['a read without maxBytes', { op: 'read', path: 'a' }],
    ['a read above the cap', { op: 'read', path: 'a', maxBytes: MAX_WORKSPACE_READ_BYTES + 1 }],
  ])('refuse a request with %s', (_, request) => {
    expect(WorkspaceRequestSchema.safeParse(request).success).toBe(false);
    const message = { type: 'workspace.request', requestId: ID, sessionId: ID2, request };
    expect(() => parseServerMessage(JSON.stringify(message))).toThrow();
  });

  it('refuse a request whose correlation id is not a UUID', () => {
    const message = { type: 'workspace.request', requestId: 'r1', sessionId: ID2, request: {} };
    expect(() => parseServerMessage(JSON.stringify(message))).toThrow();
  });

  it('carry every response and errors from the runner', () => {
    const results = [
      { status: 'ok', response: { op: 'list', ...listing } },
      { status: 'ok', response: { op: 'read', ...textFile } },
      { status: 'ok', response: { op: 'git_summary', ...summary } },
      { status: 'error', error: { code: 'not_found', message: 'No such file: a' } },
    ];
    for (const result of results) {
      const message = { type: 'workspace.response', requestId: ID, sessionId: ID2, result };
      expect(parseRunnerMessage(JSON.stringify(message))).toEqual(message);
    }
  });

  it('refuse inconsistent or unknown responses', () => {
    for (const result of [
      { status: 'ok', response: { op: 'read', ...textFile, content: null } },
      { status: 'ok', response: { op: 'git_summary', ...summary, changedFiles: 0 } },
      { status: 'ok', response: { op: 'stat', path: 'a' } },
      { status: 'error', error: { code: 'teapot', message: 'x' } },
      { status: 'error', error: { code: 'internal', message: 'x'.repeat(1001) } },
      { status: 'maybe' },
    ]) {
      expect(WorkspaceRpcResultSchema.safeParse(result).success).toBe(false);
    }
    expect(WorkspaceResponseSchema.safeParse({ op: 'list', ...listing }).success).toBe(true);
  });
});

describe('workspace errors', () => {
  it('map every code to an HTTP error status', () => {
    expect(Object.keys(WORKSPACE_ERROR_HTTP_STATUS).sort()).toEqual(
      [...WORKSPACE_ERROR_CODES].sort(),
    );
    for (const code of WORKSPACE_ERROR_CODES) {
      expect(WORKSPACE_ERROR_HTTP_STATUS[code]).toBeGreaterThanOrEqual(400);
      expect(WORKSPACE_ERROR_HTTP_STATUS[code]).toBeLessThan(600);
    }
    expect(WORKSPACE_ERROR_HTTP_STATUS.not_found).toBe(404);
    expect(WORKSPACE_ERROR_HTTP_STATUS.timeout).toBe(504);
  });

  it('extend the API error body with the code', () => {
    const body = {
      statusCode: 404,
      error: 'Not Found',
      message: 'No such file',
      code: 'not_found',
    };
    expect(WorkspaceApiErrorSchema.parse(body)).toEqual(body);
    expect(WorkspaceApiErrorSchema.safeParse({ ...body, code: undefined }).success).toBe(false);
  });
});

describe('workspace review repositories', () => {
  it("reads an older server's item without a folder as the workspace root's", () => {
    expect(WorkspaceReviewRepositoriesSchema.parse([{ id: 'root', name: 'Workspace' }])).toEqual([
      { id: 'root', name: 'Workspace', folder: '' },
    ]);
  });
});
