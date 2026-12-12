import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../log.js';
import {
  agentToolEnvironment,
  credentialHelperCommand,
  installPullRequestCommand,
  shellQuote,
  toolPaths,
} from './install.js';
import { PULL_REQUEST_REQUEST_TIMEOUT_MS } from '@app/protocol';
import { PUSH_DETECTION_TIMEOUT_MS } from '../session/session-runtime.js';
import { ask } from './tool-client.js';
import {
  MAX_TOOL_REQUEST_BYTES,
  PULL_REQUEST_ANSWER_WAIT_MS,
  PULL_REQUEST_RECORD_WAIT_MS,
  type ToolResponse,
} from './tool-protocol.js';
import { ToolServer } from './tool-server.js';

const exec = promisify(execFile);
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orch-tools-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('shellQuote', () => {
  it.each(['plain', "it's", 'a b\tc', '$(rm -rf /)', "'", ''])('survives sh: %j', async (value) => {
    const { stdout } = await exec('sh', ['-c', `printf '%s' ${shellQuote(value)}`]);
    expect(stdout).toBe(value);
  });
});

describe('credentialHelperCommand', () => {
  it('is a git shell helper with absolute paths and no secret', async () => {
    const paths = toolPaths(dir, {
      nodePath: '/usr/bin/node',
      toolsPath: "/opt/run'ner/tools.mjs",
      socketPath: '/data/runner/tools.sock',
    });
    const command = credentialHelperCommand(paths, '0b6f1c1e-5d2a-4c3b-9a8e-7f6d5c4b3a21');
    expect(command.startsWith('!')).toBe(true);
    // Git runs `sh -c '<command> "$@"' <command> get`: check the argument list sh builds.
    const { stdout } = await exec('sh', [
      '-c',
      `printf '[%s]' ${command.slice(1).replace(/^'\/usr\/bin\/node' /, '')} "$@"`,
      'helper',
      'get',
    ]);
    expect(stdout).toBe(
      "[/opt/run'ner/tools.mjs][git-credential][--socket][/data/runner/tools.sock][--session][0b6f1c1e-5d2a-4c3b-9a8e-7f6d5c4b3a21][get]",
    );
  });
});

describe('installPullRequestCommand', () => {
  it('writes an executable orch-pr that runs the tools with its arguments', async () => {
    const paths = toolPaths(dir, { nodePath: '/bin/echo', toolsPath: '/opt/runner/tools.mjs' });
    await installPullRequestCommand(paths);
    const file = join(paths.binDir, 'orch-pr');
    expect((await stat(file)).mode & 0o777).toBe(0o755);
    const { stdout } = await exec(file, ['--title', "it's done"]);
    expect(stdout).toBe("/opt/runner/tools.mjs pr --title it's done\n");
    expect(await readFile(file, 'utf8')).not.toContain('token');
  });
});

describe('agentToolEnvironment', () => {
  it('puts the tools first on PATH, names the session and socket, and disables prompts', () => {
    const paths = toolPaths('/data');
    expect(agentToolEnvironment(paths, 'id-1', '/usr/bin:/bin')).toEqual({
      PATH: '/data/runner/bin:/usr/bin:/bin',
      ORCH_SESSION_ID: 'id-1',
      ORCH_RUNNER_SOCKET: '/data/runner/tools.sock',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
    });
  });
});

describe('ToolServer', () => {
  function send(path: string, payload: string | Buffer): Promise<ToolResponse> {
    return new Promise((resolve, reject) => {
      const socket = connect(path);
      const chunks: Buffer[] = [];
      socket.on('connect', () => socket.write(payload));
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('error', reject);
      socket.on('end', () => {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ToolResponse);
      });
    });
  }

  it('answers valid requests, refuses invalid or oversized ones, and is private to its user', async () => {
    const path = join(dir, 'runner', 'tools.sock');
    const seen: string[] = [];
    const server = await ToolServer.listen(
      path,
      (request) => {
        seen.push(request.tool);
        return Promise.resolve({ exitCode: 0, stdout: 'ok\n', stderr: '' });
      },
      createLogger('silent'),
    );
    try {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      const valid = {
        v: 1,
        tool: 'git-credential',
        sessionId: '0b6f1c1e-5d2a-4c3b-9a8e-7f6d5c4b3a21',
        action: 'get',
        input: 'protocol=https\n\n',
      };
      expect(await send(path, `${JSON.stringify(valid)}\n`)).toEqual({
        exitCode: 0,
        stdout: 'ok\n',
        stderr: '',
      });
      expect(await send(path, '{"v":1,"tool":"rm -rf"}\n')).toMatchObject({ exitCode: 2 });
      expect(
        await send(path, `${JSON.stringify({ ...valid, action: 'approve' })}\n`),
      ).toMatchObject({ exitCode: 2 });
      expect(await send(path, Buffer.alloc(MAX_TOOL_REQUEST_BYTES + 10, 'a'))).toMatchObject({
        exitCode: 2,
        stderr: 'Request too large\n',
      });
      expect(seen).toEqual(['git-credential']);
    } finally {
      await server.close();
    }
    await expect(stat(path)).rejects.toThrow();
  });

  it('replaces a stale socket left by an earlier process', async () => {
    const path = join(dir, 'tools.sock');
    const first = await ToolServer.listen(
      path,
      () => Promise.reject(new Error('x')),
      createLogger('silent'),
    );
    // Not closed: the file stays, as after a crash.
    const second = await ToolServer.listen(
      path,
      () => Promise.resolve({ exitCode: 0, stdout: 'second\n', stderr: '' }),
      createLogger('silent'),
    );
    try {
      const answer = await send(
        path,
        `${JSON.stringify({ v: 1, tool: 'pull-request', sessionId: '0b6f1c1e-5d2a-4c3b-9a8e-7f6d5c4b3a21', title: 't', body: '', draft: false })}\n`,
      );
      expect(answer.stdout).toBe('second\n');
    } finally {
      await second.close();
      await first.close().catch(() => undefined);
    }
  });
});

describe('ask', () => {
  const request = {
    v: 1 as const,
    tool: 'pull-request' as const,
    sessionId: '0b6f1c1e-5d2a-4c3b-9a8e-7f6d5c4b3a21',
    title: 't',
    body: '',
    draft: false,
  };
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });

  it('starts the answer window when the runner recorded the request, not at connection', async () => {
    const path = join(dir, 'tools.sock');
    const server = await ToolServer.listen(
      path,
      async (_request, progress) => {
        await sleep(100); // the push check, then the request is recorded
        progress('recorded');
        await sleep(190); // the answer comes within the runner's window
        return { exitCode: 0, stdout: 'linked\n', stderr: '' };
      },
      createLogger('silent'),
    );
    try {
      const answer = await ask(path, request, { firstMs: 150, afterProgressMs: 250 });
      expect(answer).toEqual({ exitCode: 0, stdout: 'linked\n', stderr: '' });
    } finally {
      await server.close();
    }
  });

  it('gives up when the runner records nothing in time', async () => {
    const path = join(dir, 'tools.sock');
    const server = await ToolServer.listen(
      path,
      async () => {
        await sleep(300);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      createLogger('silent'),
    );
    try {
      await expect(ask(path, request, { firstMs: 100, afterProgressMs: 1000 })).rejects.toThrow(
        /did not answer in time/,
      );
    } finally {
      await server.close();
    }
  });

  it('waits longer than the runner in each phase', () => {
    expect(PULL_REQUEST_RECORD_WAIT_MS).toBeGreaterThanOrEqual(PUSH_DETECTION_TIMEOUT_MS + 10_000);
    expect(PULL_REQUEST_ANSWER_WAIT_MS).toBeGreaterThanOrEqual(
      PULL_REQUEST_REQUEST_TIMEOUT_MS + 10_000,
    );
  });
});
