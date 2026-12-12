import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import type { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitCommandError, runGit } from './git-command.js';

// A remote that accepts connections and never answers: git's remote helper
// (`git-remote-http`, a child of git) waits on it forever.
let server: Server;
const sockets = new Set<Socket>();
let url: string;

beforeEach(async () => {
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  server = createServer(() => {
    // Never answers.
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/acme/app.git`;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
});

describe('runGit', () => {
  it('settles at the deadline even when git’s remote helper stalls on the network', async () => {
    const started = Date.now();
    await expect(
      runGit(['ls-remote', '--', url], { cwd: tmpdir(), timeoutMs: 500 }),
    ).rejects.toThrow(GitCommandError);
    expect(Date.now() - started).toBeLessThan(4000);
    // The helper was killed with git: nothing holds the connection any more.
    await vi.waitFor(
      () => {
        expect(sockets.size).toBe(0);
      },
      { timeout: 3000 },
    );
  });

  it('settles on abort even when git’s remote helper stalls on the network', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const running = runGit(['ls-remote', '--', url], {
      cwd: tmpdir(),
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    await vi.waitFor(() => {
      expect(sockets.size).toBeGreaterThan(0);
    });
    controller.abort();
    await expect(running).rejects.toThrow(/aborted/);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('streams standard output to onStdout, and stops git once it read enough', async () => {
    const chunks: Buffer[] = [];
    const result = await runGit(['help', '--all'], {
      cwd: tmpdir(),
      onStdout: (chunk) => {
        chunks.push(chunk);
        return true;
      },
    });
    expect(result).toEqual({ code: 0, stdout: '', stderr: expect.any(String) as string });
    expect(chunks).toHaveLength(1);
  });

  it('returns the output and exit code of a command that succeeds', async () => {
    const result = await runGit(['--version'], { cwd: tmpdir() });
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^git version/);
  });
});
