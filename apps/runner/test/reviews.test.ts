// Review turns of a reviewer session: the runner checks out the pinned commit
// with a fetch credential (against the private HTTPS git host of
// test/git-host.ts), and `submit_review` writes `review.submitted` once, in a
// review turn of a session without a branch only.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PromptSource, RunnerCommand, SessionEvent } from '@app/protocol';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DriverFactory } from '../src/drivers/registry.js';
import { FAKE_REVIEW_SKIP_MARKER } from '../src/reviews/fake-reviewer.js';
import type { Runner } from '../src/runner.js';
import { attachCommand, expectCompleteLog, Harness, promptCommand, typesOf } from './helpers.js';
import { GitHost } from './git-host.js';
import { agentGit, askRunner, issuingHandler, useGitHostEnv } from './git-support.js';

let host: GitHost;
let h: Harness;

beforeAll(async () => {
  host = await GitHost.start();
  useGitHostEnv(host);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await host.close();
});

beforeEach(async () => {
  h = await Harness.create();
  h.storage.credentialHandler = issuingHandler(host);
});

afterEach(async () => {
  await h.cleanup();
});

const PR_BRANCH = 'ws/elf-run/root';

// A repository with main and a pull request branch one commit ahead.
async function makeRepo(): Promise<{ repo: string; main: string; head: string }> {
  const repo = `acme/${randomUUID()}`;
  const main = await host.createRepo(repo, { branches: [PR_BRANCH] });
  return { repo, main, head: await host.head(repo, PR_BRANCH) };
}

// Attaches a session (a reviewer: no branch, unless `branch` is given).
async function attach(
  repo: string,
  options: { driverFactory?: DriverFactory; branch?: string } = {},
): Promise<{ sessionId: string; workdir: string; runner: Runner }> {
  const sessionId = randomUUID();
  const runner = await h.startRunner(
    options.driverFactory ? { driverFactory: options.driverFactory } : {},
  );
  h.server.sendCommand(
    attachCommand(sessionId, {
      repoUrl: host.url(repo),
      ...(options.branch === undefined ? {} : { branch: options.branch }),
    }),
  );
  const ready = await h.nth(sessionId, 'session.ready');
  return { sessionId, workdir: ready.payload.workdir, runner };
}

function reviewPrompt(
  sessionId: string,
  headCommit: string,
  text = 'Review pull request #7. Submit with submit_review.',
): Extract<RunnerCommand, { kind: 'session.prompt' }> & { source: PromptSource } {
  return {
    ...promptCommand(sessionId, text),
    source: { kind: 'review_request', reviewId: randomUUID(), pullRequestNumber: 7, headCommit },
  };
}

// A driver whose turns wait until released (or cancelled), so tests can use
// the tool socket while a review turn runs.
function heldDriver(): {
  factory: DriverFactory;
  release: () => void;
  running: () => Promise<void>;
} {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const factory: DriverFactory = () => ({
    id: 'fake',
    startSession: () =>
      Promise.resolve({
        runTurn: (turn) =>
          new Promise((resolve, reject) => {
            started();
            turn.signal.addEventListener(
              'abort',
              () => {
                reject(new Error('aborted'));
              },
              { once: true },
            );
            void released.then(() => {
              resolve({ stopReason: 'end_turn', usage: null });
            });
          }),
        close: () => Promise.resolve(),
      }),
  });
  return { factory, release, running: () => running };
}

function submit(sessionId: string, review: unknown): ReturnType<typeof askRunner> {
  return askRunner(h.dataDir, {
    v: 1,
    tool: 'submit-review',
    sessionId,
    document: typeof review === 'string' ? review : JSON.stringify(review),
  });
}

const VALID = {
  verdict: 'changes_requested',
  summary: 'Two things.',
  comments: [
    { path: 'README.md', line: 1, severity: 'blocking', body: 'Fix the title.' },
    { path: 'branch.txt', severity: 'nit', body: 'Whole file.' },
  ],
};

function eventIndex(events: SessionEvent[], type: SessionEvent['type']): number {
  return events.findIndex((event) => event.type === type);
}

describe('a review turn', () => {
  it('checks out the pinned commit with a fetch credential and records the review the agent submits', async () => {
    const { repo, head } = await makeRepo();
    const { sessionId, workdir } = await attach(repo);
    const prompt = reviewPrompt(sessionId, head);
    h.server.sendCommand(prompt);
    const completed = await h.nth(sessionId, 'turn.completed');
    expect(completed.payload.stopReason).toBe('end_turn');
    const turnId = `turn-${prompt.commandId}`;

    const submitted = h.storage.ofType(sessionId, 'review.submitted');
    expect(submitted.map((event) => event.payload)).toEqual([
      {
        reviewId: prompt.source.kind === 'review_request' ? prompt.source.reviewId : '',
        turnId,
        verdict: 'changes_requested',
        summary: `Scripted review of ${head}.`,
        comments: [
          { path: 'README.md', line: 1, severity: 'blocking', body: expect.any(String) as string },
          { path: 'README.md', line: null, severity: 'nit', body: expect.any(String) as string },
        ],
      },
    ]);
    const events = h.storage.list(sessionId);
    expect(eventIndex(events, 'turn.started')).toBeLessThan(eventIndex(events, 'review.submitted'));
    expect(eventIndex(events, 'review.submitted')).toBeLessThan(
      eventIndex(events, 'turn.completed'),
    );
    const result = events.find(
      (event) =>
        event.type === 'tool.result' && event.payload.toolCallId === `${turnId}-review-submit`,
    );
    expect(result?.payload).toMatchObject({
      status: 'completed',
      output: 'Review submitted: changes requested, 2 comments.\n',
    });
    // Detached at the pinned commit; the reviewer only ever asked to read.
    expect((await agentGit(workdir, 'rev-parse', 'HEAD')).stdout.trim()).toBe(head);
    expect((await agentGit(workdir, 'symbolic-ref', '-q', 'HEAD')).code).not.toBe(0);
    expect(new Set(h.storage.credentialRequests.map(({ body }) => body.operation))).toEqual(
      new Set(['fetch']),
    );
    expectCompleteLog(h.storage, sessionId);
  });

  it('gives the agent the pull request diff, also when main moved on and the pull request is long', async () => {
    const { repo } = await makeRepo();
    // 60 more commits on the pull request branch, then main moves on.
    const head = await host.commitOn(repo, PR_BRANCH, 60);
    await host.commitOn(repo, 'main', 3);
    const { sessionId, workdir } = await attach(repo);
    h.server.sendCommand(reviewPrompt(sessionId, head, `Diff ${FAKE_REVIEW_SKIP_MARKER}`));
    await h.nth(sessionId, 'turn.completed');
    expect((await agentGit(workdir, 'rev-parse', 'HEAD')).stdout.trim()).toBe(head);
    // The change of the pull request: its 61 files, none of main's later ones.
    const diff = await agentGit(workdir, 'diff', '--name-only', 'origin/main...HEAD');
    expect(diff.code).toBe(0);
    const files = diff.stdout.trim().split('\n');
    expect(files).toHaveLength(61);
    expect(files).toContain('branch.txt');
    expect(files.some((file) => file.startsWith('main-'))).toBe(false);
    // The last commit shows its own change, not the whole tree.
    const show = await agentGit(workdir, 'show', '--name-only', '--format=', 'HEAD');
    expect(show.stdout.trim().split('\n')).toHaveLength(1);
    expect(
      (await agentGit(workdir, 'log', '--oneline', 'origin/main..HEAD')).stdout.trim().split('\n'),
    ).toHaveLength(61);
  });

  it('cannot push from a reviewer session: its credential only reads', async () => {
    const { repo, head } = await makeRepo();
    const { sessionId, workdir } = await attach(repo);
    h.server.sendCommand(reviewPrompt(sessionId, head, `Look only ${FAKE_REVIEW_SKIP_MARKER}`));
    await h.nth(sessionId, 'turn.completed');
    await agentGit(workdir, 'commit', '--quiet', '--allow-empty', '-m', 'Sneaky');
    const pushed = await agentGit(workdir, 'push', '--quiet', 'origin', 'HEAD:refs/heads/sneaky');
    expect(pushed.code).not.toBe(0);
    expect(await host.hasBranch(repo, 'sneaky')).toBe(false);
    expect(h.storage.credentialRequests.every(({ body }) => body.operation === 'fetch')).toBe(true);
  });

  it('ends without a submission when the agent submits nothing', async () => {
    const { repo, head } = await makeRepo();
    const { sessionId } = await attach(repo);
    h.server.sendCommand(reviewPrompt(sessionId, head, `Do not submit ${FAKE_REVIEW_SKIP_MARKER}`));
    const completed = await h.nth(sessionId, 'turn.completed');
    expect(completed.payload.stopReason).toBe('end_turn');
    expect(h.storage.ofType(sessionId, 'review.submitted')).toEqual([]);
  });

  it('ends with an error, without running the agent, when the commit cannot be fetched', async () => {
    const { repo } = await makeRepo();
    const { sessionId } = await attach(repo);
    h.server.sendCommand(reviewPrompt(sessionId, 'f'.repeat(40)));
    const completed = await h.nth(sessionId, 'turn.completed');
    expect(completed.payload.stopReason).toBe('error');
    const error = h.storage.ofType(sessionId, 'agent.error').at(-1)!;
    expect(error.payload).toMatchObject({ code: 'review_checkout_failed', fatal: false });
    expect(error.payload.message).toContain('f'.repeat(40));
    expect(typesOf(h.storage, sessionId)).not.toContain('tool.call');
    expect(h.storage.ofType(sessionId, 'review.submitted')).toEqual([]);
  });

  it('leaves nothing of an earlier review checkout behind', async () => {
    const { repo, main, head } = await makeRepo();
    const { sessionId, workdir } = await attach(repo);
    h.server.sendCommand(reviewPrompt(sessionId, head, `First ${FAKE_REVIEW_SKIP_MARKER}`));
    await h.nth(sessionId, 'turn.completed');
    // The agent leaves changes: an untracked file and an edited one.
    await writeFile(join(workdir, 'notes.tmp'), 'left behind\n');
    await writeFile(join(workdir, 'README.md'), 'edited\n');
    h.server.sendCommand(reviewPrompt(sessionId, main, `Second ${FAKE_REVIEW_SKIP_MARKER}`));
    await h.nth(sessionId, 'turn.completed', 2);
    expect((await agentGit(workdir, 'rev-parse', 'HEAD')).stdout.trim()).toBe(main);
    expect((await agentGit(workdir, 'status', '--porcelain')).stdout).toBe('');
  });
});

describe('submit_review', () => {
  it('refuses outside a review turn, lists every problem of an invalid review, and submits once', async () => {
    const { repo, head } = await makeRepo();
    const held = heldDriver();
    const { sessionId } = await attach(repo, { driverFactory: held.factory });
    expect(await submit(sessionId, VALID)).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining('There is no review to submit now') as string,
    });
    const prompt = reviewPrompt(sessionId, head);
    h.server.sendCommand(prompt);
    // The agent runs once the commit is checked out.
    await held.running();

    const invalid = [
      ['not json', /not valid JSON/],
      [
        {
          verdict: 'maybe',
          summary: 'x'.repeat(10_001),
          comments: [{ path: 'README.md', line: 0, severity: 'major', body: '' }],
        },
        /verdict:[\s\S]*summary:[\s\S]*comments\[0\]\.line:[\s\S]*comments\[0\]\.body:[\s\S]*comments\[0\]\.severity:/,
      ],
      [{ verdict: 'approved', extra: 1 }, /review: Unrecognized key: "extra"/],
      [
        { verdict: 'approved', comments: [{ path: '../x', line: 1, severity: 'nit', body: 'x' }] },
        /comments\[0\]\.path: Invalid workspace path/,
      ],
      [
        {
          verdict: 'approved',
          comments: [{ path: 'README.md', line: 1, severity: 'blocking', body: 'x' }],
        },
        /an approval cannot have a blocking comment/,
      ],
      [
        {
          verdict: 'approved',
          comments: Array.from({ length: 101 }, () => ({
            path: 'README.md',
            severity: 'nit',
            body: 'x',
          })),
        },
        /comments: Too big/,
      ],
      [
        {
          verdict: 'changes_requested',
          comments: [
            { path: 'missing.md', line: 1, severity: 'nit', body: 'x' },
            { path: 'README.md', line: 99, severity: 'nit', body: 'x' },
          ],
        },
        /comments\[0\]\.path: missing\.md is not a file of the reviewed commit[\s\S]*comments\[1\]\.line: README\.md has 1 line/,
      ],
    ] as const;
    for (const [review, message] of invalid) {
      const answer = await submit(sessionId, review);
      expect(answer.exitCode).toBe(2);
      expect(answer.stderr).toMatch(message);
    }
    expect(h.storage.ofType(sessionId, 'review.submitted')).toEqual([]);

    expect(await submit(sessionId, VALID)).toEqual({
      exitCode: 0,
      stdout: 'Review submitted: changes requested, 2 comments.\n',
      stderr: '',
    });
    expect(await submit(sessionId, VALID)).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining('already submitted') as string,
    });
    held.release();
    await h.nth(sessionId, 'turn.completed');
    expect(await submit(sessionId, VALID)).toMatchObject({ exitCode: 1 });
    const submitted = h.storage.ofType(sessionId, 'review.submitted');
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.payload).toMatchObject({
      turnId: `turn-${prompt.commandId}`,
      comments: [
        { path: 'README.md', line: 1, severity: 'blocking' },
        { path: 'branch.txt', line: null, severity: 'nit' },
      ],
    });
  });

  it('writes one review when two submissions race', async () => {
    const { repo, head } = await makeRepo();
    const held = heldDriver();
    const { sessionId } = await attach(repo, { driverFactory: held.factory });
    h.server.sendCommand(reviewPrompt(sessionId, head));
    // The agent runs once the commit is checked out.
    await held.running();
    const answers = await Promise.all([submit(sessionId, VALID), submit(sessionId, VALID)]);
    expect(answers.map((answer) => answer.exitCode).sort()).toEqual([0, 1]);
    held.release();
    await h.nth(sessionId, 'turn.completed');
    expect(h.storage.ofType(sessionId, 'review.submitted')).toHaveLength(1);
  });

  it('refuses in a worker session, whose review turn does not run', async () => {
    const { repo, head } = await makeRepo();
    const held = heldDriver();
    const { sessionId, workdir } = await attach(repo, {
      driverFactory: held.factory,
      branch: 'ws/worker/root',
    });
    h.server.sendCommand(reviewPrompt(sessionId, head));
    const completed = await h.nth(sessionId, 'turn.completed');
    expect(completed.payload.stopReason).toBe('error');
    expect(h.storage.ofType(sessionId, 'agent.error').at(-1)?.payload.message).toContain(
      'has a branch',
    );
    expect(await submit(sessionId, VALID)).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining('A worker session does not submit reviews') as string,
    });
    // The worker stays on its branch.
    expect((await agentGit(workdir, 'symbolic-ref', '--short', 'HEAD')).stdout.trim()).toBe(
      'ws/worker/root',
    );
  });
});

describe('a runner restart during a review turn', () => {
  it('closes the turn after a submission and never writes the review twice', async () => {
    const { repo, head } = await makeRepo();
    const held = heldDriver();
    const { sessionId, runner } = await attach(repo, { driverFactory: held.factory });
    h.server.sendCommand(reviewPrompt(sessionId, head));
    // The agent runs once the commit is checked out.
    await held.running();
    expect((await submit(sessionId, VALID)).exitCode).toBe(0);
    await h.stopRunner(runner);
    await h.startRunner({ driverFactory: heldDriver().factory });
    const completed = await h.nth(sessionId, 'turn.completed');
    expect(completed.payload.stopReason).toBe('error');
    expect(h.storage.ofType(sessionId, 'agent.error').at(-1)?.payload.code).toBe(
      'runner_restarted',
    );
    expect(await submit(sessionId, VALID)).toMatchObject({ exitCode: 1 });
    expect(h.storage.ofType(sessionId, 'review.submitted')).toHaveLength(1);
    expectCompleteLog(h.storage, sessionId);
  });

  it('closes the turn without a review when none was submitted', async () => {
    const { repo, head } = await makeRepo();
    const held = heldDriver();
    const { sessionId, runner } = await attach(repo, { driverFactory: held.factory });
    h.server.sendCommand(reviewPrompt(sessionId, head));
    // The agent runs once the commit is checked out.
    await held.running();
    await h.stopRunner(runner);
    await h.startRunner({ driverFactory: heldDriver().factory });
    await h.nth(sessionId, 'turn.completed');
    expect(await submit(sessionId, VALID)).toMatchObject({ exitCode: 1 });
    expect(h.storage.ofType(sessionId, 'review.submitted')).toEqual([]);
  });
});
