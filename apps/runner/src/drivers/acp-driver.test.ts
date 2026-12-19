import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../log.js';
import type { AgentSession, DriverEvent, TurnContext } from './agent-driver.js';
import { geminiAcp, openCodeAcp } from './acp-agents.js';
import { AcpDriver } from './acp-driver.js';

const fake = fileURLToPath(new URL('../../test/fake-acp.mjs', import.meta.url));
let dir: string;
let agent: AgentSession | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'acp-driver-'));
});

afterEach(async () => {
  await agent?.close();
  agent = undefined;
  await rm(dir, { recursive: true, force: true });
});

describe.each([geminiAcp, openCodeAcp])('$id ACP driver', (config) => {
  const onFatal = vi.fn();

  const start = () =>
    new AcpDriver({ ...config, command: [process.execPath, fake, config.id] }, dir).startSession({
      sessionId: 'product-session',
      workdir: dir,
      log: createLogger('silent'),
      onFatal,
      credential:
        config.id === 'gemini-cli'
          ? { GEMINI_API_KEY: 'test-only-secret' }
          : { OPENAI_API_KEY: 'test-only-token' },
      ...(config.id === 'opencode' && {
        modelGateway: { api: 'openai', baseUrl: 'http://server.invalid/v1' },
      }),
    });

  const turn = (text: string, signal = new AbortController().signal) => {
    const events: DriverEvent[] = [];
    const requestPermission = vi.fn().mockResolvedValue({ decision: 'deny', optionId: 'yes' });
    const context: TurnContext = {
      text,
      signal,
      turnId: 'turn',
      emit: (event) => events.push(event),
      requestPermission,
    };
    return { events, context, requestPermission };
  };

  it('maps text, thoughts, tools, permissions, plan, usage, models and attachments', async () => {
    agent = await start();
    const model = config.id === 'opencode' ? 'openai/next' : 'gemini-2.5-pro';
    expect(agent.modelCatalog?.()?.models.map(({ id }) => id)).toContain(model);
    expect(agent.modelCatalog?.()?.models.map(({ id }) => id)).not.toContain(
      'anthropic/claude-sonnet-4-6',
    );
    await agent.configure?.({ model, effort: null });
    expect(agent.modelCatalog?.()?.currentModelId).toBe(model);
    const path = join(dir, 'verified');
    await writeFile(path, 'attachment');
    const { events, context, requestPermission } = turn('first');
    const result = await agent.runTurn({
      ...context,
      attachments: [
        { id: randomUUID(), path, name: 'test.txt', mediaType: 'text/plain', size: 10 },
      ],
    });
    expect(result).toEqual({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 3 } });
    expect(events.find((event) => event.type === 'assistant.delta')?.payload.text).toBe(
      'attachment',
    );
    expect(events.find((event) => event.type === 'reasoning.delta')?.payload.text).toBe('checking');
    expect(events.find((event) => event.type === 'tool.call')?.payload.toolCallId).toBe('task');
    const tool = events.find((event) => event.type === 'tool.result')?.payload;
    expect(tool?.status).toBe('completed');
    expect(tool?.output).toContain('no');
    expect(events.find((event) => event.type === 'plan.updated')?.payload.entries).toEqual([
      { content: 'check', priority: 'medium', status: 'completed' },
    ]);
    expect(requestPermission).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: 'task' }));
  });

  it('loads the same conversation and cancels without replaying old text', async () => {
    agent = await start();
    await agent.close();
    agent = await start();
    const abort = new AbortController();
    const { events, context } = turn('cancel', abort.signal);
    const running = agent.runTurn(context);
    await vi.waitFor(() => {
      expect(events).toHaveLength(1);
    });
    abort.abort();
    await expect(running).resolves.toEqual({ stopReason: 'cancelled', usage: null });
    expect(events[0]).toMatchObject({ payload: { text: 'cancel' } });
  });

  it('classifies ACP authentication required independently of other errors', async () => {
    agent = await start();
    const auth = turn('auth');
    await expect(agent.runTurn(auth.context)).resolves.toMatchObject({ stopReason: 'error' });
    expect(auth.events).toContainEqual({
      type: 'agent.error',
      payload: {
        turnId: 'turn',
        code: 'agent_auth_missing',
        message: 'Authentication required',
        fatal: false,
      },
    });
    const malformed = turn('malformed');
    await expect(agent.runTurn(malformed.context)).resolves.toMatchObject({ stopReason: 'error' });
    const failure = malformed.events.find((event) => event.type === 'agent.error');
    expect(failure?.payload.code).toBeNull();
  });

  it('surfaces a dead process', async () => {
    agent = await start();
    await agent.runTurn(turn('die').context);
    await vi.waitFor(() => {
      expect(onFatal).toHaveBeenCalledWith(expect.objectContaining({ code: 'agent_exited' }));
    });
  });
});
