import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createLogger } from '../log.js';
import type { AgentSession, DriverEvent, TurnContext } from './agent-driver.js';
import { AiderDriver } from './aider-driver.js';

let dir: string;
let agent: AgentSession;
let binary: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aider-test-'));
  binary = join(dir, 'fake-aider');
  await writeFile(
    binary,
    `#!${process.execPath}
const fs = require('node:fs');
const after = (arg) => process.argv[process.argv.indexOf(arg) + 1];
const prompt = fs.readFileSync(after('--message-file'), 'utf8');
if (prompt === 'die') process.exit(7);
if (prompt === 'cancel') {
  console.log('waiting');
  setInterval(() => {}, 1000);
  return;
}
if (!process.argv.includes('--yes-always') || !process.argv.includes('--restore-chat-history')
  || process.env.OPENAI_API_BASE !== 'http://server.invalid/v1') process.exit(2);
const history = after('--chat-history-file');
if (!fs.existsSync(history)) fs.writeFileSync(history, prompt);
else console.log('Previous: ' + fs.readFileSync(history, 'utf8'));
if (process.argv.includes('--read')) console.log(fs.readFileSync(after('--read'), 'utf8'));
console.log('--------------\\n► **THINKING**\\nReasoning\\n------------\\n► **ANSWER**');
console.log(prompt + '\\nApplied edit to README.md\\nTokens: 10 sent, 7 received.');
`,
    { mode: 0o700 },
  );
  agent = await new AiderDriver(dir, binary).startSession({
    sessionId: 'session',
    workdir: dir,
    log: createLogger('silent'),
    approvalMode: 'auto_approve',
    modelGateway: { api: 'openai', baseUrl: 'http://server.invalid/v1' },
    credential: { OPENAI_API_KEY: 'test-only-token' },
  });
});

afterEach(async () => {
  await agent.close();
  await rm(dir, { recursive: true, force: true });
});

function turn(text: string, signal = new AbortController().signal) {
  const events: DriverEvent[] = [];
  const requestPermission = vi.fn();
  const context: TurnContext = {
    turnId: 'turn',
    text,
    signal,
    emit: (event) => events.push(event),
    requestPermission,
  };
  return { context, events, requestPermission };
}

it('restores chat history, passes read-only attachments, and translates terminal reports', async () => {
  const path = join(dir, 'attachment');
  await writeFile(path, 'attachment contents');
  const first = turn('first');
  await expect(
    agent.runTurn({
      ...first.context,
      attachments: [
        { id: 'test-attachment', name: 'note.txt', path, mediaType: 'text/plain', size: 19 },
      ],
    }),
  ).resolves.toEqual({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 7 } });
  expect(first.events.find((event) => event.type === 'assistant.delta')?.payload.text).toBe(
    'attachment contents\n',
  );
  expect(first.events.find((event) => event.type === 'reasoning.delta')?.payload.text).toBe(
    'Reasoning\n',
  );
  expect(first.events.find((event) => event.type === 'tool.call')?.payload.kind).toBe('edit');
  expect(first.events.find((event) => event.type === 'tool.result')?.payload.status).toBe(
    'completed',
  );
  expect(first.requestPermission).not.toHaveBeenCalled();
  const second = turn('second');
  await agent.runTurn(second.context);
  expect(second.events[0]).toMatchObject({ payload: { text: 'Previous: first\n' } });
});

it('surfaces a non-zero exit and stops the running process when interrupted', async () => {
  await expect(agent.runTurn(turn('die').context)).rejects.toThrow('code 7');
  const abort = new AbortController();
  const running = turn('cancel', abort.signal);
  const result = agent.runTurn(running.context);
  await vi.waitFor(() => {
    expect(running.events.length).toBeGreaterThan(0);
  });
  abort.abort();
  await expect(result).resolves.toEqual({ stopReason: 'cancelled', usage: null });
});
