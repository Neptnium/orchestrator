import { execFile } from 'node:child_process';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { MAX_CHANGED_FILES } from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { secrets } from '../src/secrets.js';
import {
  diffTurnFiles,
  diffWorkspaceFiles,
  snapshotTurnFiles,
  snapshotWorkspaceFiles,
} from '../src/session/turn-files.js';
import { readBufferedEvents, waitFor } from './helpers.js';
import { runtimeHarness, type RuntimeHarness } from './runtime-harness.js';

const exec = promisify(execFile);
const signal = new AbortController().signal;
const GIT_DEADLINE_MS = 15_000;
const TURN_WAIT_MS = GIT_DEADLINE_MS * 3 + 10_000;
vi.setConfig({ testTimeout: TURN_WAIT_MS + 10_000 });
let harness: RuntimeHarness | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

async function git(workdir: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args],
    { cwd: workdir },
  );
  return stdout;
}

it('records only the turn’s changes, including in-turn commits, with path redaction and ordered timestamps', async () => {
  const secretPath = 'fixture-path-should-be-redacted';
  secrets.add(secretPath);
  harness = await runtimeHarness(
    async ({ signal: abort }) => {
      const cwd = join(harness!.root, 'workspace');
      await rename(join(cwd, 'before.md'), join(cwd, 'after.md'));
      await writeFile(join(cwd, secretPath), 'secret path\n');
      await writeFile(join(cwd, 'ignored.txt'), 'ignored\n');
      await rm(join(cwd, 'delete.txt'));
      await writeFile(join(cwd, 'prior.txt'), 'old\nuncommitted\nturn\n');
      await git(cwd, 'add', '--all');
      await git(cwd, 'commit', '-m', 'turn changes');
      expect(abort.aborted).toBe(false);
      return { stopReason: 'end_turn', usage: null };
    },
    { turnFilesDeadlineMs: GIT_DEADLINE_MS },
  );
  const workdir = join(harness.root, 'workspace');
  await git(workdir, 'init');
  await writeFile(join(workdir, '.gitignore'), 'ignored.txt\n');
  await writeFile(join(workdir, 'before.md'), 'same contents\n');
  await writeFile(join(workdir, 'delete.txt'), 'deleted line\n');
  await writeFile(join(workdir, 'prior.txt'), 'old\n');
  await git(workdir, 'add', '--all');
  await git(workdir, 'commit', '-m', 'initial');
  await writeFile(join(workdir, 'prior.txt'), 'old\nuncommitted\n');
  await harness.prompt();
  const store = harness.store;
  await waitFor(
    async () => (await readBufferedEvents(store)).some((event) => event.type === 'turn.completed'),
    'turn completed',
    TURN_WAIT_MS,
  );
  const events = await readBufferedEvents(store);
  const started = events.find((event) => event.type === 'turn.started');
  const files = events.find((event) => event.type === 'files.changed');
  const completed = events.find((event) => event.type === 'turn.completed');
  expect(files?.payload).toEqual({
    turnId: started?.payload.turnId,
    totalFiles: 4,
    linesAdded: 2,
    linesRemoved: 1,
    files: [
      { path: 'after.md', previousPath: 'before.md', change: 'renamed', added: 0, removed: 0 },
      { path: 'delete.txt', previousPath: null, change: 'deleted', added: 0, removed: 1 },
      { path: 'prior.txt', previousPath: null, change: 'modified', added: 1, removed: 0 },
    ],
  });
  expect(files?.seq).toBe((completed?.seq ?? 0) - 1);
  expect(Date.parse(completed!.ts)).toBeGreaterThanOrEqual(Date.parse(started!.ts));
});

it('prefixes file changes from each checkout with its workspace folder', async () => {
  harness = await runtimeHarness(() => Promise.resolve({ stopReason: 'end_turn', usage: null }));
  const workdir = join(harness.root, 'workspace');
  const folders = ['front', 'back'];
  for (const folder of folders) {
    const cwd = join(workdir, folder);
    await mkdir(cwd);
    await git(cwd, 'init');
    await writeFile(join(cwd, 'file.txt'), 'original\n');
  }
  const before = await snapshotWorkspaceFiles(workdir, folders, signal, GIT_DEADLINE_MS);
  for (const folder of folders)
    await writeFile(join(workdir, folder, 'file.txt'), 'original\nchanged\n');
  const diff = await diffWorkspaceFiles(workdir, 'turn-id', before, signal, GIT_DEADLINE_MS);
  expect(diff?.totalFiles).toBe(2);
  expect(diff?.files.map(({ path }) => path)).toEqual(['front/file.txt', 'back/file.txt']);
});

it('bounds listed paths while preserving totals and leaves the real index untouched', async () => {
  harness = await runtimeHarness(() => Promise.resolve({ stopReason: 'end_turn', usage: null }));
  const workdir = join(harness.root, 'workspace');
  expect(await snapshotTurnFiles(workdir, signal, GIT_DEADLINE_MS)).toBeNull();
  await git(workdir, 'init');
  await writeFile(join(workdir, 'staged.txt'), 'index\n');
  await git(workdir, 'add', 'staged.txt');
  await writeFile(join(workdir, 'staged.txt'), 'worktree\n');
  const before = await snapshotTurnFiles(workdir, signal, GIT_DEADLINE_MS);
  await mkdir(join(workdir, 'added'));
  await Promise.all(
    Array.from({ length: MAX_CHANGED_FILES + 1 }, (_value, index) =>
      writeFile(join(workdir, 'added', String(index)), 'line\n'),
    ),
  );
  const after = await snapshotTurnFiles(workdir, signal, GIT_DEADLINE_MS);
  expect(before).not.toBeNull();
  expect(after).not.toBeNull();
  const diff = await diffTurnFiles(workdir, 'turn-id', before!, after!, signal, GIT_DEADLINE_MS);
  expect(diff).toMatchObject({
    totalFiles: MAX_CHANGED_FILES + 1,
    linesAdded: MAX_CHANGED_FILES + 1,
    linesRemoved: 0,
  });
  expect(diff?.files).toHaveLength(MAX_CHANGED_FILES);
  expect(await git(workdir, 'show', ':staged.txt')).toBe('index\n');
  expect(await snapshotTurnFiles(workdir, AbortSignal.abort())).toBeNull();
});

it('omits whole paths at the configured event budget and still emits the turn totals', async () => {
  const paths = ['a'.repeat(160), 'z'.repeat(160)];
  const eventPayloadBytes = 430;
  harness = await runtimeHarness(
    async () => {
      const workdir = join(harness!.root, 'workspace');
      for (const path of paths) await writeFile(join(workdir, path), 'added\n');
      return { stopReason: 'end_turn', usage: null };
    },
    { eventPayloadBytes, turnFilesDeadlineMs: GIT_DEADLINE_MS },
  );
  await git(join(harness.root, 'workspace'), 'init');
  await harness.prompt();
  const store = harness.store;
  await waitFor(
    async () => (await readBufferedEvents(store)).some((event) => event.type === 'turn.completed'),
    'turn completed',
    TURN_WAIT_MS,
  );
  const files = (await readBufferedEvents(store)).find((event) => event.type === 'files.changed');
  expect(files?.payload).toMatchObject({
    totalFiles: 2,
    linesAdded: 2,
    linesRemoved: 0,
    files: [{ path: paths[0], change: 'added' }],
  });
  expect(Buffer.byteLength(JSON.stringify(files?.payload))).toBeLessThanOrEqual(eventPayloadBytes);
});
