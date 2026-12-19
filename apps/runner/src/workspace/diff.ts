import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import {
  isWorkspacePath,
  MAX_WORKSPACE_PATCH_BYTES,
  MAX_WORKSPACE_REVIEW_COMMITS,
  MAX_WORKSPACE_REVIEW_FILES,
  type WorkspaceRequest,
  type WorkspaceResponse,
  type WorkspaceRpcResult,
  type WorkspaceSnapshot,
} from '@app/protocol';
import { secrets } from '../secrets.js';
import { workspaceGit } from './git.js';

type Change = Extract<WorkspaceResponse, { op: 'review_changes' }>['files'][number];
type Git = (args: string[], maxBuffer?: number) => Promise<string>;
type OpenFile = (path: string) => Promise<FileHandle | Buffer | null>;
type FileSample = {
  oid: string;
  mode: string;
  lines: number;
  binary: boolean;
  prefix: Buffer;
  size: number;
};
type SampleCache = Map<string, { stamp: string | null; sample: FileSample }>;
type DiffEntry = {
  path: string;
  source: string | null;
  before: string;
  after: string;
  oldMode: string;
  mode: string;
  status: Change['status'];
  additions: number | null;
  deletions: number | null;
};
type ReviewFile = { entry: DiffEntry; change: Change; untracked?: FileSample };
type Comparison = { from: string; to?: string };
type ObjectFormat = 'sha1' | 'sha256';

const statusByCode = new Map<string, Change['status']>([
  ['A', 'added'],
  ['M', 'modified'],
  ['U', 'modified'],
  ['D', 'deleted'],
  ['R', 'renamed'],
  ['C', 'copied'],
  ['T', 'type_changed'],
]);
const diffOptions = [
  '--no-ext-diff',
  '--no-textconv',
  '--ignore-submodules=all',
  '--find-renames=50%',
  '--diff-algorithm=myers',
  '--indent-heuristic',
  '-l1000',
];
const zeros = /^0+$/;
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function validPath(path: string): boolean {
  return (
    path !== '' &&
    isWorkspacePath(path) &&
    !path.split('/').some((part) => part.toLowerCase() === '.git') &&
    !path.includes('\uFFFD') &&
    secrets.redact(path) === path
  );
}

function identity(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function gitExit(error: unknown, code: number): boolean {
  return (error as { code?: unknown }).code === code;
}

function bufferLimit(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
}

async function resolveCommit(git: Git, ref: string): Promise<string | null> {
  const sha = await git([
    'rev-parse',
    '--verify',
    '--quiet',
    '--end-of-options',
    ref + '^{commit}',
  ]).then(
    (output) => output.trim(),
    (error: unknown) => {
      if (gitExit(error, 1)) return '';
      throw error;
    },
  );
  return objectId.test(sha) ? sha : null;
}

async function baseOf(
  git: Git,
  head: string | null,
  baseBranch: string | null,
): Promise<string | null> {
  if (head === null) return null;
  const refs =
    baseBranch === null
      ? [
          'refs/remotes/origin/HEAD',
          'refs/remotes/origin/main',
          'refs/remotes/origin/master',
          'refs/heads/main',
          'refs/heads/master',
        ]
      : [`refs/remotes/origin/${baseBranch}`, `refs/heads/${baseBranch}`];
  for (const ref of refs) {
    const base = await resolveCommit(git, ref);
    if (base === null) continue;
    const common = await git(['merge-base', head, base]).then(
      (output) => output.trim(),
      (error: unknown) => {
        if (gitExit(error, 1)) return '';
        throw error;
      },
    );
    if (objectId.test(common)) return common;
  }
  return null;
}

function emptyTree(format: ObjectFormat): string {
  return createHash(format).update('tree 0\0').digest('hex');
}

function revisions({ from, to }: Comparison): string[] {
  return to === undefined ? [from] : [from, to];
}

async function compare(git: Git, pair: Comparison): Promise<DiffEntry[]> {
  const raw = await git([
    'diff',
    ...diffOptions,
    '--raw',
    '--numstat',
    '--no-abbrev',
    '-z',
    ...revisions(pair),
    '--',
  ]);
  const tokens = raw.split('\0');
  const entries = new Map<string, DiffEntry>();
  let i = 0;
  for (let token = tokens[i]; token?.startsWith(':'); token = tokens[i]) {
    i++;
    const [oldMode = '', mode = '', before = '', after = '', code = ''] = token.slice(1).split(' ');
    const source = code[0] === 'R' || code[0] === 'C' ? (tokens[i++] ?? '') : null;
    const path = tokens[i++] ?? '';
    const status = statusByCode.get(code[0] ?? '');
    if (status === undefined || !validPath(path) || (source !== null && !validPath(source)))
      continue;
    entries.set(path, {
      path,
      source,
      before,
      after,
      oldMode,
      mode,
      status,
      additions: null,
      deletions: null,
    });
  }
  for (; i < tokens.length; i++) {
    const record = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(tokens[i] ?? '');
    if (record === null) continue;
    const [, additions, deletions, name] = record;
    if (name === '') i += 2;
    const entry = entries.get((name === '' ? tokens[i] : name) ?? '');
    if (entry !== undefined && additions !== '-') {
      entry.additions = Number(additions);
      entry.deletions = Number(deletions);
    }
  }
  return [...entries.values()];
}

function sampleStamp(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

async function sampleFile(
  open: OpenFile,
  path: string,
  format: ObjectFormat,
  signal: AbortSignal,
  cache: SampleCache,
  preview: boolean,
): Promise<FileSample | null> {
  signal.throwIfAborted();
  const file = await open(path);
  if (file === null) return null;
  const cached = cache.get(path);
  if (Buffer.isBuffer(file)) {
    // Git stores the link's literal target as the blob. Never open that target.
    if (cached?.stamp === null && cached.sample.prefix.equals(file)) return cached.sample;
    const oid = createHash(format).update(`blob ${file.length}\0`).update(file).digest('hex');
    const text = file.toString('utf8');
    const lines = text.split('\n').length - Number(text.endsWith('\n'));
    const sample = { oid, mode: '120000', lines, binary: false, prefix: file, size: file.length };
    cache.set(path, { stamp: null, sample });
    return sample;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return null;
    const stamp = sampleStamp(stat);
    if (cached?.stamp === stamp) return cached.sample;
    const hash = createHash(format).update(`blob ${stat.size}\0`);
    const prefix = Buffer.alloc(Math.min(stat.size, preview ? MAX_WORKSPACE_PATCH_BYTES : 8000));
    const buffer = Buffer.alloc(64 * 1024);
    let read = 0;
    let lines = 0;
    let last = 10;
    while (read < stat.size) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(
        buffer,
        0,
        Math.min(buffer.length, stat.size - read),
        read,
      );
      if (bytesRead === 0) throw new Error('Review file changed while reading');
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      if (read < prefix.length) chunk.copy(prefix, read);
      for (let newline = chunk.indexOf(10); newline >= 0; newline = chunk.indexOf(10, newline + 1))
        lines++;
      last = chunk[chunk.length - 1] ?? 10;
      read += bytesRead;
    }
    if (stamp !== sampleStamp(await file.stat())) {
      throw new Error('Review file changed while reading');
    }
    let binary = prefix.subarray(0, 8000).includes(0);
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(prefix, { stream: prefix.length < read });
    } catch {
      binary = true;
    }
    const sample = {
      oid: hash.digest('hex'),
      mode: stat.mode & 0o100 ? '100755' : '100644',
      lines: lines + Number(last !== 10),
      binary,
      prefix: preview ? prefix : Buffer.alloc(0),
      size: read,
    };
    cache.set(path, { stamp, sample });
    return sample;
  } finally {
    await file.close();
  }
}

function reviewFile(entry: DiffEntry, untracked?: FileSample): ReviewFile {
  const { path, source, before, after, oldMode, mode, status, additions, deletions } = entry;
  return {
    entry,
    untracked,
    change: {
      path,
      previousPath: source,
      status,
      additions,
      deletions,
      identity: identity([
        path,
        source,
        before,
        after,
        oldMode,
        mode,
        status,
        additions,
        deletions,
      ]),
    },
  };
}

async function workingFiles(
  git: Git,
  sample: (path: string) => Promise<FileSample | null>,
  base: string,
  previewPath?: string,
): Promise<ReviewFile[]> {
  const [tracked, names] = await Promise.all([
    compare(git, { from: base }),
    git(['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const untracked = names.split('\0').filter(validPath);
  const files: ReviewFile[] = [];
  // Batch reads to bound open descriptors and retain only patch-sized previews when needed.
  async function addTracked(entry: DiffEntry): Promise<ReviewFile> {
    if (zeros.test(entry.after) && (entry.mode.startsWith('100') || entry.mode === '120000')) {
      const file = await sample(entry.path);
      if (file === null) throw new Error('Review entry is not a regular file');
      entry.after = file.oid;
    }
    return reviewFile(entry);
  }
  async function addUntracked(path: string): Promise<ReviewFile | null> {
    const file = await sample(path).catch((error: unknown) => {
      if (
        ['ELOOP', 'ENOTDIR', 'ENOENT', 'ENXIO'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        return null;
      throw error;
    });
    if (file === null) return null;
    return reviewFile(
      {
        path,
        source: null,
        before: '0'.repeat(file.oid.length),
        after: file.oid,
        oldMode: '000000',
        mode: file.mode,
        status: 'added',
        additions: file.binary ? null : file.lines,
        deletions: file.binary ? null : 0,
      },
      path === previewPath ? file : undefined,
    );
  }
  const combined = [...tracked, ...untracked];
  for (let i = 0; i < combined.length; i += 8) {
    const batch = await Promise.all(
      combined
        .slice(i, i + 8)
        .map((entry) => (typeof entry === 'string' ? addUntracked(entry) : addTracked(entry))),
    );
    files.push(...batch.filter((file): file is ReviewFile => file !== null));
  }
  const unique = new Map(files.map((file) => [file.change.path, file]));
  return [...unique.values()].sort((a, b) =>
    a.change.path < b.change.path ? -1 : Number(a.change.path > b.change.path),
  );
}

function untrackedPatch(file: FileSample, path: string): string {
  const name = JSON.stringify('b/' + path);
  const header = `diff --git ${JSON.stringify('a/' + path)} ${name}\nnew file mode ${file.mode}\n`;
  if (file.lines === 0) return header;
  const text = file.prefix.toString('utf8');
  const newline = text.endsWith('\n');
  const lines = (newline ? text.slice(0, -1) : text).split('\n');
  return `${header}--- /dev/null\n+++ ${name}\n@@ -0,0 +1,${file.lines} @@\n${lines.map((line) => '+' + line).join('\n')}\n${newline ? '' : '\\ No newline at end of file\n'}`;
}

async function readPatch(git: Git, pair: Comparison, file: ReviewFile) {
  const { change, untracked } = file;
  if (change.additions === null || untracked?.binary)
    return { kind: 'binary', patch: null } as const;
  if (untracked !== undefined && untracked.size > MAX_WORKSPACE_PATCH_BYTES) {
    return { kind: 'too_large', patch: null } as const;
  }
  const raw =
    untracked !== undefined
      ? untrackedPatch(untracked, change.path)
      : await git(
          [
            'diff',
            ...diffOptions,
            '--patch',
            '--no-color',
            '--full-index',
            '--unified=3',
            '--inter-hunk-context=0',
            '--src-prefix=a/',
            '--dst-prefix=b/',
            ...revisions(pair),
            '--',
            ...(change.previousPath === null ? [] : [change.previousPath]),
            change.path,
          ],
          MAX_WORKSPACE_PATCH_BYTES,
        ).catch((error: unknown) => {
          if (bufferLimit(error)) return null;
          throw error;
        });
  const patch = raw === null ? null : secrets.redact(raw);
  if (patch === null || Buffer.byteLength(patch) > MAX_WORKSPACE_PATCH_BYTES) {
    return { kind: 'too_large', patch: null } as const;
  }
  return { kind: 'text', patch } as const;
}

async function reachable(git: Git, head: string, sha: string): Promise<boolean> {
  if ((await resolveCommit(git, sha)) !== sha) return false;
  return git(['merge-base', '--is-ancestor', sha, head]).then(
    () => true,
    (error: unknown) => {
      if (gitExit(error, 1)) return false;
      throw error;
    },
  );
}

function unavailable(message: string): WorkspaceRpcResult {
  return { status: 'error', error: { code: 'not_found', message } };
}

/**
 * Computes repository-scoped review data without writing the index or worktree.
 * @param cwd - Descriptor-anchored repository checkout.
 * @param gitDir - Verified Git metadata location.
 * @param open - Descriptor-anchored opener, returning null for unsupported file types.
 * @param request - Review request with the authorized repository target.
 * @param signal - Shared deadline.
 * @returns Snapshot and the requested review data.
 */
export async function reviewWorkspace(
  cwd: string,
  gitDir: string,
  open: (path: string) => Promise<FileHandle | Buffer | null>,
  request: Extract<WorkspaceRequest, { repository: string }>,
  signal: AbortSignal,
): Promise<WorkspaceRpcResult> {
  const run: Git = (args, maxBuffer) => workspaceGit(cwd, signal, args, gitDir, maxBuffer);
  const [formatName, config] = await Promise.all([
    run(['rev-parse', '--show-object-format']),
    run(['config', '--null', '--name-only', '--list']),
  ]);
  const format: ObjectFormat = formatName.trim() === 'sha256' ? 'sha256' : 'sha1';
  const filterOverrides = [
    ...new Set(
      config.split('\0').filter((key) => /^filter\..*\.(clean|process|required)$/.test(key)),
    ),
  ].flatMap((key) => ['-c', `${key}=${key.endsWith('.required') ? 'false' : ''}`]);
  const git: Git = (args, maxBuffer) => run([...filterOverrides, ...args], maxBuffer);
  const head = await resolveCommit(git, 'HEAD');
  const previewPath = request.op === 'review_patch' ? request.path : undefined;
  const cachedSamples: SampleCache = new Map();
  // Patch verification rechecks Git metadata and file stamps. Unchanged bytes
  // are read once across the snapshot, scoped comparison and consistency check.
  const sample = (path: string): Promise<FileSample | null> =>
    sampleFile(open, path, format, signal, cachedSamples, path === previewPath);
  const workingBase = head ?? emptyTree(format);
  const working = await workingFiles(git, sample, workingBase, previewPath);
  const snapshot: WorkspaceSnapshot = {
    head,
    workingTree: identity(working.map(({ change }) => change.identity)),
  };
  const shared = { repository: request.repository, snapshot };

  if (request.op === 'review_commits') {
    const base = await baseOf(git, head, request.baseBranch);
    const log =
      head === null || base === null || base === head
        ? ''
        : await git([
            'log',
            '-z',
            '--format=%H%x00%s',
            `--max-count=${MAX_WORKSPACE_REVIEW_COMMITS + 1}`,
            `${base}..${head}`,
            '--',
          ]);
    const fields = log.split('\0');
    const commits = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const sha = fields[i] ?? '';
      if (objectId.test(sha)) {
        commits.push({ sha, subject: secrets.redact(fields[i + 1] ?? '').slice(0, 512) });
      }
    }
    return {
      status: 'ok',
      response: {
        op: request.op,
        ...shared,
        truncated: commits.length > MAX_WORKSPACE_REVIEW_COMMITS,
        commits: commits.slice(0, MAX_WORKSPACE_REVIEW_COMMITS),
      },
    };
  }

  const scope = request.comparison;
  let pair: Comparison = { from: workingBase };
  if (scope.scope === 'branch' && head !== null) {
    const from = await baseOf(git, head, request.baseBranch);
    if (from === null && request.baseBranch !== null)
      return unavailable('Repository base is not available locally');
    pair = { from: from ?? head };
  } else if (scope.scope === 'commit' || scope.scope === 'range') {
    const to = scope.scope === 'commit' ? scope.commit : scope.to;
    if (head === null || !(await reachable(git, head, to)))
      return unavailable('Commit is not in this checkout history');
    if (scope.scope === 'range' && !(await reachable(git, head, scope.from))) {
      return unavailable('Commit is not in this checkout history');
    }
    pair = {
      from:
        scope.scope === 'range'
          ? scope.from
          : ((await resolveCommit(git, to + '^')) ?? emptyTree(format)),
      to,
    };
  }
  const files =
    pair.to === undefined && pair.from === workingBase
      ? working
      : pair.to === undefined
        ? await workingFiles(git, sample, pair.from, previewPath)
        : (await compare(git, pair)).map((entry) => reviewFile(entry));
  if (request.op === 'review_changes') {
    return {
      status: 'ok',
      response: {
        op: request.op,
        ...shared,
        files: files.slice(0, MAX_WORKSPACE_REVIEW_FILES).map(({ change }) => change),
        truncated: files.length > MAX_WORKSPACE_REVIEW_FILES,
      },
    };
  }
  const file = files.find(({ change }) => change.path === request.path);
  if (file === undefined) return unavailable('File is not changed in this scope');
  const patch = await readPatch(git, pair, file);
  if (pair.to === undefined) {
    const latest = (await workingFiles(git, sample, pair.from)).find(
      ({ change }) => change.path === request.path,
    );
    if (latest?.change.identity !== file.change.identity) {
      return {
        status: 'error',
        error: { code: 'busy', message: 'File changed while computing its patch' },
      };
    }
  }
  return {
    status: 'ok',
    response: {
      op: request.op,
      ...shared,
      path: request.path,
      identity: file.change.identity,
      ...patch,
    },
  };
}
