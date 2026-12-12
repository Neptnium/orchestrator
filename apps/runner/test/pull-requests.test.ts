// The fake agent's git flow end to end: it commits, pushes with the helper
// credential (the runner reports `branch.pushed`), and runs `orch-pr`, which
// writes `pull_request.requested` and waits for the server's
// `session.link_pull_request` or `session.fail_pull_request` command.
import { randomUUID } from 'node:crypto';
import type { RunnerCommand, SessionEvent } from '@app/protocol';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAKE_GIT_FLOW_FILE,
  FAKE_GIT_FLOW_MARKER,
  FAKE_PULL_REQUEST_TITLE,
} from '../src/drivers/fake-agent-driver.js';
import type { Runner } from '../src/runner.js';
import { attachCommand, expectCompleteLog, Harness, promptCommand, typesOf } from './helpers.js';
import { GitHost } from './git-host.js';
import { agentGit, issuingHandler, useGitHostEnv } from './git-support.js';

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

const BRANCH = 'ws/elf-run/root';
const SHIP = `Ship it ${FAKE_GIT_FLOW_MARKER}`;

async function attachWorker(
  options: { branch?: boolean; pullRequestTimeoutMs?: number } = {},
): Promise<{ sessionId: string; repo: string; workdir: string; runner: Runner }> {
  const repo = `acme/${randomUUID()}`;
  await host.createRepo(repo);
  const sessionId = randomUUID();
  const runner = await h.startRunner(
    options.pullRequestTimeoutMs === undefined
      ? {}
      : { git: { pullRequestTimeoutMs: options.pullRequestTimeoutMs } },
  );
  h.server.sendCommand(
    attachCommand(sessionId, {
      repoUrl: host.url(repo),
      ...(options.branch === false ? {} : { branch: BRANCH }),
    }),
  );
  const ready = await h.nth(sessionId, 'session.ready');
  return { sessionId, repo, workdir: ready.payload.workdir, runner };
}

function linkCommand(
  sessionId: string,
  requestId: string | null,
  overrides: Partial<Extract<RunnerCommand, { kind: 'session.link_pull_request' }>> = {},
): Extract<RunnerCommand, { kind: 'session.link_pull_request' }> {
  return {
    kind: 'session.link_pull_request',
    commandId: randomUUID(),
    sessionId,
    requestId,
    origin: 'agent',
    number: 42,
    title: FAKE_PULL_REQUEST_TITLE,
    draft: false,
    headRef: BRANCH,
    baseRef: 'main',
    ...overrides,
  };
}

function indexOf(events: SessionEvent[], predicate: (event: SessionEvent) => boolean): number {
  const index = events.findIndex(predicate);
  expect(index).toBeGreaterThanOrEqual(0);
  return index;
}

// The tool.result of the fake flow's n-th step (1 commit, 2 push, 3 orch-pr).
function stepResult(events: SessionEvent[], turnId: string, step: number) {
  const event = events.find(
    (candidate) =>
      candidate.type === 'tool.result' &&
      candidate.payload.toolCallId === `${turnId}-g${String(step)}`,
  );
  return event?.type === 'tool.result' ? event.payload : undefined;
}

describe('the pull request tool', () => {
  it('commits, pushes (branch.pushed), asks for the pull request and prints the link', async () => {
    const { sessionId, repo } = await attachWorker();
    const prompt = promptCommand(sessionId, SHIP);
    h.server.sendCommand(prompt);
    const requested = await h.nth(sessionId, 'pull_request.requested');
    const turnId = `turn-${prompt.commandId}`;
    expect(requested.payload).toEqual({
      requestId: expect.any(String) as string,
      turnId,
      toolCallId: null,
      title: FAKE_PULL_REQUEST_TITLE,
      body: `Opened by the fake agent in ${turnId}.`,
      draft: false,
    });
    h.server.sendCommand(linkCommand(sessionId, requested.payload.requestId));
    await h.nth(sessionId, 'turn.completed');

    const head = await host.head(repo, BRANCH);
    const pushed = h.storage.ofType(sessionId, 'branch.pushed');
    expect(pushed.map((event) => event.payload)).toEqual([
      {
        branch: BRANCH,
        headCommit: head,
        previousCommit: null,
        forced: false,
        commitCount: 1,
        commits: [
          {
            sha: head,
            subject: `Fake change (${turnId})`,
            authoredAt: expect.stringMatching(/Z$/) as string,
            replaces: null,
          },
        ],
      },
    ]);
    const events = h.storage.list(sessionId);
    const linked = h.storage.ofType(sessionId, 'pull_request.linked')[0]!;
    expect(linked.payload).toMatchObject({
      requestId: requested.payload.requestId,
      number: 42,
      origin: 'agent',
    });
    // Pushed before asked; answered before the tool returned; all within the turn.
    const order = [
      indexOf(events, (event) => event.type === 'branch.pushed'),
      indexOf(events, (event) => event.type === 'pull_request.requested'),
      indexOf(events, (event) => event.type === 'pull_request.linked'),
      indexOf(
        events,
        (event) => event.type === 'tool.result' && event.payload.toolCallId === `${turnId}-g3`,
      ),
      indexOf(events, (event) => event.type === 'turn.completed'),
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(stepResult(events, turnId, 3)).toMatchObject({
      status: 'completed',
      exitCode: 0,
      output: expect.stringContaining('Pull request #42 is open') as string,
    });
    expect(h.storage.commands.get(linked.payload.commandId)?.status).toBe('acked');
    expectCompleteLog(h.storage, sessionId);
  });

  it('reports a refusal to the agent and records pull_request.failed', async () => {
    const { sessionId } = await attachWorker();
    const prompt = promptCommand(sessionId, SHIP);
    h.server.sendCommand(prompt);
    const requested = await h.nth(sessionId, 'pull_request.requested');
    const commandId = randomUUID();
    h.server.sendCommand({
      kind: 'session.fail_pull_request',
      commandId,
      sessionId,
      requestId: requested.payload.requestId,
      code: 'rejected',
      message: 'No commits between main and the branch.',
    });
    await h.nth(sessionId, 'turn.completed');
    expect(h.storage.ofType(sessionId, 'pull_request.failed')[0]!.payload).toEqual({
      commandId,
      requestId: requested.payload.requestId,
      code: 'rejected',
      message: 'No commits between main and the branch.',
    });
    expect(stepResult(h.storage.list(sessionId), `turn-${prompt.commandId}`, 3)).toMatchObject({
      status: 'failed',
      exitCode: 1,
      output: expect.stringContaining(
        '(rejected): No commits between main and the branch.',
      ) as string,
    });
  });

  it('stops waiting after the deadline, and still records a later answer', async () => {
    const { sessionId } = await attachWorker({ pullRequestTimeoutMs: 300 });
    const prompt = promptCommand(sessionId, SHIP);
    h.server.sendCommand(prompt);
    const requested = await h.nth(sessionId, 'pull_request.requested');
    await h.nth(sessionId, 'turn.completed');
    expect(stepResult(h.storage.list(sessionId), `turn-${prompt.commandId}`, 3)).toMatchObject({
      status: 'failed',
      exitCode: 3,
      output: expect.stringContaining('The request stays open') as string,
    });
    h.server.sendCommand(linkCommand(sessionId, requested.payload.requestId));
    const linked = await h.nth(sessionId, 'pull_request.linked');
    expect(linked.payload.requestId).toBe(requested.payload.requestId);
  });

  it('reports each later push against the previous one', async () => {
    const { sessionId, repo } = await attachWorker({ pullRequestTimeoutMs: 100 });
    h.server.sendCommand(promptCommand(sessionId, SHIP));
    await h.nth(sessionId, 'turn.completed');
    const first = await host.head(repo, BRANCH);
    h.server.sendCommand(promptCommand(sessionId, SHIP));
    await h.nth(sessionId, 'turn.completed', 2);
    const second = await host.head(repo, BRANCH);
    expect(
      h.storage.ofType(sessionId, 'branch.pushed').map((event) => event.payload),
    ).toMatchObject([
      { headCommit: first, previousCommit: null, forced: false, commitCount: 1 },
      { headCommit: second, previousCommit: first, forced: false, commitCount: 1 },
    ]);
  });

  it('refuses in a session without a branch, and writes no request', async () => {
    const { sessionId, workdir } = await attachWorker({ branch: false });
    // Without a branch the session's credential only reads: the push fails.
    h.server.sendCommand(promptCommand(sessionId, SHIP));
    await h.nth(sessionId, 'turn.completed');
    expect(h.storage.ofType(sessionId, 'pull_request.requested')).toEqual([]);
    expect(h.storage.ofType(sessionId, 'branch.pushed')).toEqual([]);
    expect(typesOf(h.storage, sessionId)).not.toContain('branch.created');
    expect((await agentGit(workdir, 'log', '--format=%s', '-1')).stdout).toContain('Fake change');
    expect(await agentGit(workdir, 'ls-files', FAKE_GIT_FLOW_FILE)).toMatchObject({ code: 0 });
  });

  it('applies a link command once, also when it is delivered again or after a restart', async () => {
    const { sessionId, runner } = await attachWorker();
    const link = linkCommand(sessionId, null, { origin: 'user', number: 7, draft: true });
    h.server.sendCommand(link);
    await h.nth(sessionId, 'pull_request.linked');
    const acks = () => h.storage.commands.get(link.commandId)?.acks ?? 0;
    h.server.redeliver(link.commandId);
    await vi.waitFor(() => {
      expect(acks()).toBe(2);
    });
    // The ack is lost: the server resends the command to the next runner process.
    await h.stopRunner(runner);
    h.storage.forgetAck(link.commandId);
    await h.startRunner();
    await vi.waitFor(() => {
      expect(acks()).toBe(3);
    });
    expect(
      h.storage.ofType(sessionId, 'pull_request.linked').map((event) => event.payload),
    ).toEqual([
      {
        commandId: link.commandId,
        requestId: null,
        origin: 'user',
        number: 7,
        title: FAKE_PULL_REQUEST_TITLE,
        draft: true,
        headRef: BRANCH,
        baseRef: 'main',
      },
    ]);
  });

  it('rejects a link command for a detached session', async () => {
    const { sessionId } = await attachWorker();
    h.server.sendCommand({
      kind: 'session.detach',
      commandId: randomUUID(),
      sessionId,
      reason: 'stop',
    });
    await h.nth(sessionId, 'session.detached');
    const link = linkCommand(sessionId, null);
    h.server.sendCommand(link);
    await vi.waitFor(() => {
      expect(h.storage.commands.get(link.commandId)?.status).toBe('rejected');
    });
    expect(h.storage.ofType(sessionId, 'pull_request.linked')).toEqual([]);
  });
});

describe('prompt sources', () => {
  it('copies the source of session.prompt into user.message', async () => {
    const { sessionId } = await attachWorker();
    const source = {
      kind: 'review_comments' as const,
      pullRequestNumber: 42,
      origin: 'built_in' as const,
      reviewId: randomUUID(),
      commentCount: 2,
    };
    const prompt = { ...promptCommand(sessionId, 'Fix the review comments'), source };
    h.server.sendCommand(prompt);
    const message = await h.nth(sessionId, 'user.message');
    expect(message.payload).toMatchObject({ commandId: prompt.commandId, source });
    const started = await h.nth(sessionId, 'turn.started');
    expect(started.payload.commandId).toBe(prompt.commandId);
  });
});
