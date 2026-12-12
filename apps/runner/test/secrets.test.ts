import { MAX_EVENT_TEXT_CHARS } from '@app/protocol';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentProcess, agentEnvironment } from '../src/drivers/agent-process.js';
import { describeInput } from '../src/drivers/claude-code-driver.js';
import { createLogger } from '../src/log.js';
import { secrets } from '../src/secrets.js';
import { cloneRepository } from '../src/session/workspace.js';
import { readBufferedEvents, waitFor } from './helpers.js';
import { type RuntimeHarness, runtimeHarness } from './runtime-harness.js';

// Synthetic values only: real credentials are never used in tests.
const SECRET = 'synthetic-claude-token-for-f07-tests';

let harness: RuntimeHarness | null = null;

afterEach(async () => {
  await harness?.cleanup();
  harness = null;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
});

describe('F07: known secret values never reach logs, events or errors', () => {
  it('redacts them from events and from driver errors', async () => {
    secrets.add(SECRET);
    harness = await runtimeHarness((turn) => {
      turn.emit({
        type: 'assistant.delta',
        payload: { turnId: turn.turnId, messageId: 'm', text: `echoing ${SECRET}` },
      });
      return Promise.reject(new Error(`stderr tail: token=${SECRET}`));
    });
    const h = harness;
    await h.prompt();
    await waitFor(
      async () => (await readBufferedEvents(h.store)).some((e) => e.type === 'turn.completed'),
      'turn',
    );
    const written = await readFile(join(h.store.dir, 'events.jsonl'), 'utf8');
    expect(written).not.toContain(SECRET);
    expect(written).toContain('[redacted]');
    const error = (await readBufferedEvents(h.store)).find((e) => e.type === 'agent.error');
    expect(error?.payload).toMatchObject({ message: 'stderr tail: token=[redacted]' });
  });

  it('redacts them from log lines', () => {
    secrets.add(SECRET);
    const lines: string[] = [];
    const log = createLogger('info', (line) => lines.push(line));
    log.error(`failed with ${SECRET}`, { stderr: `x ${SECRET} y` });
    expect(lines.join('')).not.toContain(SECRET);
  });
});

describe('F07: children get no credential they do not need', () => {
  it('git never receives the Claude credential', async () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = SECRET;
    const bin = await mkdtemp(join(tmpdir(), 'orch-fake-git-'));
    const dump = join(bin, 'env.txt');
    await writeFile(join(bin, 'git'), `#!/bin/sh\nenv > "${dump}"\nexit 1\n`, { mode: 0o755 });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    try {
      await cloneRepository(
        'https://example.invalid/repo.git',
        join(bin, 'target'),
        new AbortController().signal,
      ).catch(() => undefined);
    } finally {
      process.env.PATH = previousPath;
    }
    expect(existsSync(dump)).toBe(true);
    const env = await readFile(dump, 'utf8');
    expect(env).not.toContain(SECRET);
    expect(env).toContain('GIT_TERMINAL_PROMPT=0');
    await rm(bin, { recursive: true, force: true });
  });

  it('only the Claude adapter keeps the Claude credential', () => {
    const base = {
      PATH: '/usr/bin',
      HOME: '/home/agent',
      CLAUDE_CODE_OAUTH_TOKEN: SECRET,
      ORCH_RUNNER_TOKEN: 'runner-token-value',
    };
    const codex = agentEnvironment(base);
    expect(codex.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(codex.ORCH_RUNNER_TOKEN).toBeUndefined();
    expect(codex.PATH).toBe('/usr/bin');
    const claude = agentEnvironment(base, {}, ['CLAUDE_CODE_OAUTH_TOKEN']);
    expect(claude.CLAUDE_CODE_OAUTH_TOKEN).toBe(SECRET);
  });
});

describe('F07: redaction happens before text is split or shortened', () => {
  it('a token split across two stderr reads is still redacted', async () => {
    secrets.add(SECRET);
    const script = [
      `process.stderr.write('auth failed: ${SECRET.slice(0, 15)}');`,
      `setTimeout(() => process.stderr.write('${SECRET.slice(15)} (end)\\n'), 100);`,
    ].join('');
    const child = new AgentProcess(process.execPath, ['-e', script], tmpdir(), {});
    await child.exited;
    expect(child.stderr()).not.toContain(SECRET.slice(0, 15));
    expect(child.stderr()).toContain('auth failed: [redacted] (end)');
  });

  it('a token across the length limit of an error message is redacted, not cut', async () => {
    secrets.add(SECRET);
    harness = await runtimeHarness(() => Promise.resolve({ stopReason: 'end_turn', usage: null }), {
      startSession: () => Promise.reject(new Error(`${'x'.repeat(1990)}${SECRET}`)),
    });
    const h = harness;
    const error = (await readBufferedEvents(h.store)).find((event) => event.type === 'agent.error');
    expect(error).toBeDefined();
    expect(JSON.stringify(error)).not.toContain(SECRET.slice(0, 9));
  });
});

describe('F07: redaction before every cut (second review)', () => {
  it('shows an unterminated last stderr line while the process is alive', async () => {
    secrets.add(SECRET);
    const script = `process.stderr.write('Invalid API key ${SECRET}'); setTimeout(() => {}, 30000);`;
    const child = new AgentProcess(process.execPath, ['-e', script], tmpdir(), {});
    try {
      // Well before the process ends (no final 'end' event yet).
      await waitFor(() => child.stderr().includes('Invalid API key'), 'stderr line', 3000);
      expect(child.stderr()).toBe('Invalid API key [redacted]');
    } finally {
      await child.stop(100);
    }
  });

  it('a token across the 64 KiB overflow of an unterminated line is not kept in part', async () => {
    secrets.add(SECRET);
    const child = new AgentProcess(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      tmpdir(),
      {},
    );
    try {
      const stderr = (child as unknown as { child: { stderr: NodeJS.EventEmitter } }).child.stderr;
      stderr.emit('data', `${'a'.repeat(70 * 1024)}${SECRET.slice(0, 12)}`);
      stderr.emit('data', `${SECRET.slice(12)} rest of the line\n`);
      expect(child.stderr()).not.toContain(SECRET.slice(12));
    } finally {
      await child.stop(100);
    }
  });

  it('describes a tool input with the secret redacted before it is shortened', () => {
    secrets.add(SECRET);
    const description = describeInput(`${'x'.repeat(1995)}${SECRET}`);
    expect(description).not.toContain(SECRET.slice(0, 5));
  });

  it('redacts an event before bounding cuts it', async () => {
    secrets.add(SECRET);
    harness = await runtimeHarness((turn) => {
      turn.emit({
        type: 'tool.result',
        payload: {
          turnId: turn.turnId,
          toolCallId: 'c',
          status: 'completed',
          output: `${'x'.repeat(MAX_EVENT_TEXT_CHARS - 5)}${SECRET}`,
        },
      });
      return Promise.resolve({ stopReason: 'end_turn', usage: null });
    });
    const h = harness;
    await h.prompt();
    await waitFor(
      async () => (await readBufferedEvents(h.store)).some((e) => e.type === 'turn.completed'),
      'turn',
    );
    const result = (await readBufferedEvents(h.store)).find((e) => e.type === 'tool.result');
    expect(JSON.stringify(result)).not.toContain(SECRET.slice(0, 5));
  });
});

describe('F07: unterminated stderr lines never expose part of a secret (third review)', () => {
  const emit = (child: AgentProcess, text: string) => {
    (child as unknown as { child: { stderr: NodeJS.EventEmitter } }).child.stderr.emit(
      'data',
      text,
    );
  };
  const live = () =>
    new AgentProcess(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], tmpdir(), {});

  it('the rest of an overflowing line is dropped, wherever a secret sits in it', async () => {
    secrets.add(SECRET);
    const child = live();
    try {
      emit(child, `${'a'.repeat(70 * 1024 - 4096 - 20)}${SECRET}${'b'.repeat(4096)}`);
      emit(child, ' end\n');
      expect(child.stderr()).not.toContain(SECRET.slice(20));
      expect(child.stderr()).not.toContain('b');
    } finally {
      await child.stop(100);
    }
  });

  it('a secret whose end has not arrived yet is hidden in the visible last line', async () => {
    secrets.add(SECRET);
    const child = live();
    try {
      emit(child, `Invalid API key ${SECRET.slice(0, 20)}`);
      expect(child.stderr()).not.toContain(SECRET.slice(0, 20));
      expect(child.stderr()).toContain('Invalid API key');
      emit(child, `${SECRET.slice(20)}\n`);
      expect(child.stderr()).toBe('Invalid API key [redacted]');
    } finally {
      await child.stop(100);
    }
  });

  it('a line after an overflow never starts in the middle of a character', async () => {
    const child = live();
    try {
      // An odd length: a cut 4,096 units from the end would land mid-pair.
      emit(child, `${'\u{1F600}'.repeat(40 * 1024)}x`);
      emit(child, 'tail\nnext line\n');
      const lines = child.stderr().split('\n');
      expect(lines.at(-1)).toBe('next line');
      expect(lines).toHaveLength(2);
      expect(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
          lines[0] ?? '',
        ),
      ).toBe(false);
    } finally {
      await child.stop(100);
    }
  });
});
