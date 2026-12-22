// A SessionRuntime driven directly (no WebSocket), with a scripted driver.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunnerCommand } from '@app/protocol';
import type {
  AgentSession,
  DriverSessionContext,
  TurnContext,
  TurnResult,
} from '../src/drivers/agent-driver.js';
import { SessionRuntime } from '../src/session/session-runtime.js';
import { SessionStore } from '../src/store/session-store.js';
import { testLog, waitFor } from './helpers.js';

export interface RuntimeHarness {
  store: SessionStore;
  runtime: SessionRuntime;
  root: string;
  /** Sends a command; returns how the runtime answered it. */
  command(
    command: Exclude<RunnerCommand, { kind: 'session.attach' | 'sandbox.sleep' }>,
  ): Promise<{ acked: boolean; rejected: string | null }>;
  prompt(text?: string): Promise<void>;
  cleanup(): Promise<void>;
}

/**
 * Creates an attached runtime whose driver runs `turn` for every prompt.
 * Never starts a real agent CLI.
 */
export async function runtimeHarness(
  turn: (ctx: TurnContext) => Promise<TurnResult>,
  options: {
    startSession?: (ctx: DriverSessionContext) => Promise<AgentSession>;
    eventPayloadBytes?: number;
    turnFilesDeadlineMs?: number;
    approvalSwitchTimeoutMs?: number;
    conversationContext?: string;
  } = {},
): Promise<RuntimeHarness> {
  const root = await mkdtemp(join(tmpdir(), 'orch-runtime-'));
  const sessionId = randomUUID();
  const store = await SessionStore.create(join(root, 'runner', 'sessions'), {
    sessionId,
    commandId: randomUUID(),
    nextSeq: 2,
    session: {
      name: 'harness',
      driver: 'fake',
      repoUrl: null,
      workdir: null,
      ...(options.conversationContext === undefined
        ? {}
        : {
            role: 'orchestrator',
            conversationContext: options.conversationContext,
          }),
    },
  });
  const runtime = new SessionRuntime({
    store,
    eventPayloadBytes: options.eventPayloadBytes,
    turnFilesDeadlineMs: options.turnFilesDeadlineMs,
    approvalSwitchTimeoutMs: options.approvalSwitchTimeoutMs,
    dataDir: root,
    driverOptions: { fakeSpeed: 0.001, dataDir: root },
    log: testLog,
    onEvent: () => undefined,
    driverFactory: () => ({
      id: 'fake',
      startSession:
        options.startSession ??
        (() => Promise.resolve({ runTurn: turn, close: () => Promise.resolve() })),
    }),
  });
  await runtime.start();
  await waitFor(() => store.state.attached, 'attached');
  const command: RuntimeHarness['command'] = async (cmd) => {
    const result = { acked: false, rejected: null as string | null };
    await runtime.handleCommand(cmd, {
      ack: () => {
        result.acked = true;
      },
      reject: (message: string) => {
        result.rejected = message;
      },
    });
    return result;
  };
  return {
    store,
    runtime,
    root,
    command,
    prompt: async (text = 'do it') => {
      await command({ kind: 'session.prompt', commandId: randomUUID(), sessionId, text });
    },
    cleanup: async () => {
      await runtime.halt();
      await store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
