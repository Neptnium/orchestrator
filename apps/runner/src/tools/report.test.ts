import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWorkerReport } from './report.js';
import { ask } from './tool-client.js';
import { RUNNER_SOCKET_ENV, SESSION_ID_ENV } from './tool-protocol.js';

vi.mock('./tool-client.js', () => ({ ask: vi.fn() }));
const sessionId = randomUUID();

beforeEach(() => {
  vi.stubEnv(RUNNER_SOCKET_ENV, '/runner/tools.sock');
  vi.stubEnv(SESSION_ID_ENV, sessionId);
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.mocked(ask).mockResolvedValue({ exitCode: 0, stdout: 'Recorded\n', stderr: '' });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe('orch-report', () => {
  it('sends the validated report and uses the caller’s ID on retries', async () => {
    const id = randomUUID();
    const prUrl = 'https://github.com/example/repo/pull/42';
    const args = [
      '--waiting',
      '--for',
      '1h30m',
      '--note',
      'CI is running',
      '--pr',
      prUrl,
      '--id',
      id,
    ];
    expect(await runWorkerReport(args)).toBe(0);
    expect(ask).toHaveBeenCalledWith(
      '/runner/tools.sock',
      {
        v: 1,
        tool: 'report',
        sessionId,
        report: { id, state: 'waiting', note: 'CI is running', prUrl, waitingForMs: 5_400_000 },
      },
      expect.any(Object),
    );
  });

  it.each([
    ['done', '--for', '10m'],
    ['waiting', '--for', '59s'],
    ['--waiting', '--for', '24h1m'],
    ['--waiting', '--for', '1hm'],
    ['done', '--note', 'a'.repeat(1001)],
    ['done', '--pr', 'javascript:alert(0)'],
    ['done', '--pr', 'https://user:password@example.com/repo/pull/42'],
    ['unknown'],
  ])('rejects invalid input %j before contacting the runner', async (...args) => {
    expect(await runWorkerReport(args)).toBe(2);
    expect(ask).not.toHaveBeenCalled();
  });
});
