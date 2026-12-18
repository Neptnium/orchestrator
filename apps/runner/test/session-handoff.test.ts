import { randomUUID } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import type { RunnerCommand } from '@app/protocol';
import { expect, it, vi } from 'vitest';
import type { AgentDriver, TurnContext, TurnResult } from '../src/drivers/agent-driver.js';
import type { ToolResponse } from '../src/tools/tool-protocol.js';
import { GitHost } from './git-host.js';
import { issuingHandler, useGitHostEnv } from './git-support.js';
import { attachCommand, Harness, promptCommand, waitFor } from './helpers.js';

it('runs a note request as a normal turn and reloads the driver before the next prompt after transfer', async () => {
  const h = await Harness.create();
  const close = vi.fn(() => Promise.resolve());
  const runTurn = vi.fn((turn: TurnContext): Promise<TurnResult> => {
    turn.emit({
      type: 'assistant.delta',
      payload: {
        turnId: turn.turnId,
        messageId: 'message',
        text: 'Branch is ready for the next agent.',
      },
    });
    return Promise.resolve({ stopReason: 'end_turn', usage: null });
  });
  const startSession = vi.fn<AgentDriver['startSession']>(() =>
    Promise.resolve({ close, runTurn }),
  );
  try {
    await h.startRunner({ driverFactory: () => ({ id: 'fake', startSession }) });
    const sessionId = randomUUID();
    await h.attach(sessionId);
    const note = promptCommand(
      sessionId,
      'Write a handoff note for the agent who will continue this session.',
    );
    h.server.sendCommand(note);
    expect((await h.nth(sessionId, 'turn.started')).payload.commandId).toBe(note.commandId);
    await h.nth(sessionId, 'turn.completed');
    expect(h.storage.ofType(sessionId, 'assistant.delta').at(-1)?.payload.text).toBe(
      'Branch is ready for the next agent.',
    );

    const from = randomUUID();
    const transfer: RunnerCommand = {
      kind: 'session.transfer',
      commandId: randomUUID(),
      sessionId,
      actorId: from,
      fromUserId: from,
      toUserId: randomUUID(),
      actorEmail: 'from@example.test',
      fromEmail: 'from@example.test',
      toEmail: 'to@example.test',
      note: 'Continue the work.',
      conversationContext: '[{"role":"user","text":"Earlier conversation"}]',
    };
    h.server.sendCommand(transfer);
    h.server.sendCommand(promptCommand(sessionId, 'Next message'));
    expect((await h.nth(sessionId, 'session.transferred')).payload).toMatchObject({
      commandId: transfer.commandId,
      toUserId: transfer.toUserId,
    });
    await h.nth(sessionId, 'turn.completed', 2);
    expect(startSession).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(runTurn.mock.calls[1]?.[0].text).toContain('Earlier conversation');
    expect(runTurn.mock.calls[1]?.[0].text).toContain('Next message');
  } finally {
    await h.cleanup();
  }
});

it('keeps the driver closed after restarting during a pending handoff', async () => {
  const h = await Harness.create();
  const runTurn = vi.fn(() => Promise.resolve({ stopReason: 'end_turn' as const, usage: null }));
  const startSession = vi.fn<AgentDriver['startSession']>(() =>
    Promise.resolve({ runTurn, close: () => Promise.resolve() }),
  );
  const driverFactory = (): AgentDriver => ({ id: 'fake', startSession });
  try {
    const runner = await h.startRunner({ driverFactory });
    const sessionId = randomUUID();
    await h.attach(sessionId);
    const from = randomUUID();
    const transition = {
      handoffId: randomUUID(),
      fromUserId: from,
      toUserId: randomUUID(),
      actorId: from,
      actorEmail: 'sender@example.test',
      fromEmail: 'sender@example.test',
      toEmail: 'recipient@example.test',
      note: null,
    };
    h.server.sendCommand({
      sessionId,
      kind: 'session.handoff',
      commandId: randomUUID(),
      transition: { ...transition, action: 'requested' },
    });
    await h.nth(sessionId, 'session.handoff');
    await h.stopRunner(runner);
    await h.startRunner({ driverFactory });
    expect(startSession).toHaveBeenCalledTimes(1);
    h.server.sendCommand({
      sessionId,
      kind: 'session.handoff',
      commandId: randomUUID(),
      transition: { ...transition, action: 'cancelled' },
    });
    await h.nth(sessionId, 'session.handoff', 2);
    expect(startSession).toHaveBeenCalledTimes(2);
    expect(runTurn).not.toHaveBeenCalled();
  } finally {
    await h.cleanup();
  }
});

it.each(['declined', 'cancelled', 'expired'] as const)(
  'records the %s transition even if the sender’s driver cannot restart',
  async (action) => {
    const h = await Harness.create();
    const runTurn = vi.fn(() => Promise.resolve({ stopReason: 'end_turn' as const, usage: null }));
    const startSession = vi
      .fn<AgentDriver['startSession']>()
      .mockResolvedValueOnce({ runTurn, close: () => Promise.resolve() })
      .mockRejectedValue(new Error('The sender’s driver could not start'));
    try {
      await h.startRunner({ driverFactory: () => ({ id: 'fake', startSession }) });
      const sessionId = randomUUID();
      await h.attach(sessionId);
      const sender = randomUUID();
      const transition = {
        handoffId: randomUUID(),
        fromUserId: sender,
        toUserId: randomUUID(),
        actorId: sender,
        fromEmail: 'sender@example.test',
        toEmail: 'recipient@example.test',
        actorEmail: 'sender@example.test',
        note: null,
      };
      h.server.sendCommand({
        kind: 'session.handoff',
        sessionId,
        commandId: randomUUID(),
        transition: { ...transition, action: 'requested' },
      });
      await h.nth(sessionId, 'session.handoff');
      const commandId = randomUUID();
      h.server.sendCommand({
        kind: 'session.handoff',
        sessionId,
        commandId,
        transition: { ...transition, action },
      });
      await h.nth(sessionId, 'agent.error');
      await waitFor(
        () => h.storage.commands.get(commandId)?.status !== 'pending',
        'resolution receipt',
      );
      expect(h.storage.commands.get(commandId)?.status).toBe('acked');
      expect((await h.nth(sessionId, 'session.handoff', 2)).payload.action).toBe(action);
      h.server.sendCommand(promptCommand(sessionId, 'A prompt after the handoff'));
      await h.nth(sessionId, 'user.message');
      expect(runTurn).not.toHaveBeenCalled();
    } finally {
      await h.cleanup();
    }
  },
);

it('interrupts a turn and swaps the actual agent, CLI files and cached git credential', async () => {
  const h = await Harness.create();
  const host = await GitHost.start();
  useGitHostEnv(host);
  const repo = 'fixtures/handoff';
  const sessionId = randomUUID();
  const sender = randomUUID();
  const recipient = randomUUID();
  const senderCredential = `fixture-sender-${randomUUID()}`;
  const recipientCredential = `fixture-recipient-${randomUUID()}`;
  let credential = senderCredential;
  let agentCredential: string | undefined;
  let home: string | undefined;
  const issued: string[] = [];
  h.storage.credentialHandler = issuingHandler(host, { issued });
  h.storage.agentCredentialHandler = (id, { requestId }) =>
    h.sealedCredential(id, requestId, [{ name: 'OPENAI_API_KEY', value: credential }]);
  const closed = vi.fn(() => {
    agentCredential = undefined;
    return Promise.resolve();
  });
  const runTurn = vi.fn(
    (turn: TurnContext): Promise<TurnResult> =>
      new Promise((resolve) => {
        turn.signal.addEventListener(
          'abort',
          () => {
            resolve({ stopReason: 'cancelled', usage: null });
          },
          { once: true },
        );
      }),
  );
  const startSession = vi.fn<AgentDriver['startSession']>((ctx) => {
    agentCredential = ctx.credential?.['OPENAI_API_KEY'];
    home = ctx.instructions?.home;
    return Promise.resolve({ runTurn, close: closed });
  });
  const gitCredential = (): Promise<string> =>
    new Promise((resolve, reject) => {
      const socket = connect(join(h.dataDir, 'runner', 'tools.sock'));
      const remote = new URL(host.url(repo));
      const request = {
        v: 1,
        tool: 'git-credential',
        sessionId,
        action: 'get',
        input: `protocol=https\nhost=${remote.host}\npath=${remote.pathname.slice(1)}\n\n`,
      };
      const chunks: Buffer[] = [];
      socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
      socket.on('error', reject);
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('end', () => {
        resolve((JSON.parse(Buffer.concat(chunks).toString('utf8')) as ToolResponse).stdout);
      });
    });
  try {
    await host.createRepo(repo);
    await h.startRunner({ driverFactory: () => ({ id: 'fake', startSession }) });
    h.server.sendCommand(attachCommand(sessionId, { repoUrl: host.url(repo) }));
    await h.nth(sessionId, 'session.ready');
    expect(agentCredential).toBe(senderCredential);
    const oldGit = await gitCredential();
    expect(oldGit).toContain('password=');
    const localAuth = join(home!, '.codex', 'auth.json');
    const gitStore = join(home!, '.git-credentials');
    await mkdir(join(home!, '.codex'), { recursive: true });
    await writeFile(localAuth, senderCredential);
    await writeFile(gitStore, oldGit);

    h.server.sendCommand(promptCommand(sessionId, 'Active work'));
    await h.nth(sessionId, 'turn.started');
    await waitFor(() => runTurn.mock.calls.length === 1, 'driver entered the turn');
    const queued = promptCommand(sessionId, 'Queued work');
    h.server.sendCommand(queued);
    await h.nth(sessionId, 'user.message', 2);
    const transition = {
      handoffId: randomUUID(),
      fromUserId: sender,
      toUserId: recipient,
      actorId: sender,
      actorEmail: 'sender@example.test',
      fromEmail: 'sender@example.test',
      toEmail: 'recipient@example.test',
      note: null,
    };
    h.server.sendCommand({
      sessionId,
      kind: 'session.handoff',
      commandId: randomUUID(),
      transition: { ...transition, action: 'requested' },
    });
    expect((await h.nth(sessionId, 'turn.completed')).payload.stopReason).toBe('cancelled');
    expect((await h.nth(sessionId, 'prompt.cancelled')).payload).toEqual({
      commandId: queued.commandId,
      reason: 'handoff',
    });
    await h.nth(sessionId, 'session.handoff');
    expect(closed).toHaveBeenCalledTimes(1);
    expect(agentCredential).toBeUndefined();
    expect(await gitCredential()).toBe('');

    credential = recipientCredential;
    h.server.sendCommand({
      sessionId,
      kind: 'session.handoff',
      commandId: randomUUID(),
      transition: {
        ...transition,
        actorId: recipient,
        actorEmail: transition.toEmail,
        action: 'accepted',
      },
      selection: { driver: 'fake', model: null },
    });
    expect((await h.nth(sessionId, 'session.handoff', 2)).payload.action).toBe('accepted');
    expect(agentCredential).toBe(recipientCredential);
    expect(startSession).toHaveBeenCalledTimes(2);
    for (const path of [localAuth, gitStore])
      await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    const newGit = await gitCredential();
    expect(newGit).toContain('password=');
    expect(newGit).not.toBe(oldGit);
    expect(runTurn).toHaveBeenCalledTimes(1);
  } finally {
    await h.cleanup();
    vi.unstubAllEnvs();
    await host.close();
  }
});
