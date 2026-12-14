import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ask } from '../tools/tool-client.js';
import {
  RUNNER_SOCKET_ENV,
  SESSION_ID_ENV,
  TOOL_PROTOCOL_VERSION,
} from '../tools/tool-protocol.js';
import { runOrchestratorCommand } from './commands.js';

vi.mock('../tools/tool-client.js', () => ({ ask: vi.fn() }));

const workerSessionId = '01900000-0000-7000-8000-000000002e71';
const requestId = '01900000-0000-7000-8000-000000002e72';

beforeEach(() => {
  vi.stubEnv(RUNNER_SOCKET_ENV, '/test/tools.sock');
  vi.stubEnv(SESSION_ID_ENV, 'orchestrator');
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.mocked(ask).mockResolvedValue({ exitCode: 0, stdout: '{}\n', stderr: '' });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('orch-worker', () => {
  it.each([
    {
      argv: ['list', '--include-archived'],
      request: { op: 'list_workers', includeArchived: true },
    },
    {
      argv: [
        'create',
        '--title',
        'First worker',
        '--prompt',
        'Inspect the workspace',
        '--name',
        'inspect',
        '--driver',
        'codex',
        '--model',
        'test-model',
        '--effort',
        'high',
        '--approval-mode',
        'auto',
      ],
      request: {
        op: 'create_worker',
        title: 'First worker',
        prompt: 'Inspect the workspace',
        name: 'inspect',
        driver: 'codex',
        model: 'test-model',
        effort: 'high',
        approvalMode: 'auto',
      },
    },
    {
      argv: ['send', '--worker', workerSessionId, '--text', 'Report what you found'],
      request: { op: 'message_worker', workerSessionId, text: 'Report what you found' },
    },
    {
      argv: ['stop', '--worker', workerSessionId],
      request: { op: 'stop_worker', workerSessionId },
    },
    {
      argv: ['output', '--worker', workerSessionId, '--max-chars', '100'],
      request: { op: 'read_worker_output', workerSessionId, maxChars: 100 },
    },
    {
      argv: ['output', '--worker', workerSessionId],
      request: { op: 'read_worker_output', workerSessionId },
    },
  ])('parses $argv into the existing wire request', async ({ argv, request }) => {
    expect(await runOrchestratorCommand([...argv, '--request-id', requestId])).toBe(0);
    expect(ask).toHaveBeenCalledWith(
      '/test/tools.sock',
      {
        v: TOOL_PROTOCOL_VERSION,
        tool: 'orchestrator',
        sessionId: 'orchestrator',
        requestId,
        request,
      },
      { firstMs: 40_000, afterProgressMs: null },
    );
  });

  it.each(
    [[], ['unknown'], ['__proto__'], ['create', '--unknown'], ['send', '--text']].map((argv) => ({
      argv,
    })),
  )('rejects invalid arguments $argv locally', async ({ argv }) => {
    expect(await runOrchestratorCommand(argv)).toBe(2);
    expect(process.stderr.write).toHaveBeenCalledWith(
      expect.stringContaining('Usage: orch-worker'),
    );
    expect(ask).not.toHaveBeenCalled();
  });

  it('shows top-level and subcommand help without a socket', async () => {
    vi.stubEnv(RUNNER_SOCKET_ENV, undefined);
    expect(await runOrchestratorCommand(['--help'])).toBe(0);
    expect(await runOrchestratorCommand(['output', '-h'])).toBe(0);
    expect(process.stdout.write).toHaveBeenCalledWith(
      expect.stringContaining('list|create|send|stop|output'),
    );
    expect(process.stdout.write).toHaveBeenCalledWith(
      expect.stringContaining('orch-worker output --worker'),
    );
    expect(ask).not.toHaveBeenCalled();
  });
});
