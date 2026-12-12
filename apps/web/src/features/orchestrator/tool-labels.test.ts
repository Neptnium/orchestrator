import { describe, expect, it } from 'vitest';
import { orchestratorToolLabel, orchestratorToolOp, toolWorkerId } from './tool-labels';

describe('orchestratorToolOp', () => {
  it.each([
    ['mcp__orchestrator__create_worker', 'create_worker'],
    ['orchestrator: message_worker', 'message_worker'],
    ['orchestrator.stop_worker', 'stop_worker'],
    ['list_workers', 'list_workers'],
    ['  mcp__orch__read_worker_output ', 'read_worker_output'],
  ])('recognises %s as %s', (title, op) => {
    expect(orchestratorToolOp({ name: 'other', title })).toBe(op);
  });

  it('falls back on the tool name when the title says something else', () => {
    expect(orchestratorToolOp({ name: 'create_worker', title: 'Create a worker' })).toBe(
      'create_worker',
    );
  });

  it.each([
    'Read src/stop_worker',
    'pnpm test list_workers',
    'mcp__other__create_workers',
    'Bash',
    'stop_worker.ts',
  ])('leaves %s alone', (title) => {
    expect(orchestratorToolOp({ name: 'other', title })).toBeNull();
  });
});

describe('toolWorkerId', () => {
  it('reads the worker of a call, in either spelling', () => {
    expect(toolWorkerId({ workerSessionId: ' abc ' })).toBe('abc');
    expect(toolWorkerId({ worker_session_id: 'def' })).toBe('def');
    expect(toolWorkerId({ workerSessionId: '' })).toBeNull();
    expect(toolWorkerId(null)).toBeNull();
    expect(toolWorkerId('abc')).toBeNull();
  });
});

describe('orchestratorToolLabel', () => {
  const done = { input: {}, status: 'completed' } as const;

  it('labels each tool, running then done', () => {
    expect(orchestratorToolLabel('list_workers', { ...done, status: 'running' }, null)).toBe(
      'Listing workers',
    );
    expect(orchestratorToolLabel('list_workers', done, null)).toBe('Listed workers');
    expect(orchestratorToolLabel('message_worker', done, 'speed-trap')).toBe('Messaged speed-trap');
    expect(orchestratorToolLabel('stop_worker', { ...done, status: 'running' }, 'elf-run')).toBe(
      'Stopping elf-run',
    );
    expect(orchestratorToolLabel('read_worker_output', done, 'elf-run')).toBe(
      'Read the output of elf-run',
    );
  });

  it('names the worker a call creates from its input, never as raw JSON', () => {
    const input = { title: "OSINT easy : footing de l'elfe en GPX (elf-run)", prompt: 'Crée…' };
    expect(orchestratorToolLabel('create_worker', { ...done, input }, null)).toBe(
      "Created worker OSINT easy : footing de l'elfe en GPX (elf-run)",
    );
    // Codex reports no input for an MCP call.
    expect(orchestratorToolLabel('create_worker', { input: null, status: 'running' }, null)).toBe(
      'Creating a worker',
    );
    expect(orchestratorToolLabel('create_worker', { input: null, status: 'failed' }, null)).toBe(
      'Created a worker',
    );
  });

  it('says "a worker" when the worker is unknown', () => {
    expect(orchestratorToolLabel('message_worker', done, null)).toBe('Messaged a worker');
  });
});
