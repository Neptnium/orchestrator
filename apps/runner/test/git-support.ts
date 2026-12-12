// Shared pieces of the git tests: the git host's env stubbed into this
// worker (so the runner's git, the fake agent's git and the tests' own git
// find it), a credential route that issues the host's tokens, and the
// agent-side git commands tests run in a session's workspace.
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { vi } from 'vitest';
import type { ToolResponse } from '../src/tools/tool-protocol.js';
import type { CredentialHandler } from './fake-server.js';
import type { GitHost } from './git-host.js';

const exec = promisify(execFile);

export function useGitHostEnv(host: GitHost): void {
  for (const [name, value] of Object.entries(host.env)) vi.stubEnv(name, value);
}

export function repoOf(repoUrl: string): string {
  return new URL(repoUrl).pathname.slice(1).replace(/\.git$/, '');
}

// The real server's rule, simplified: a token for the asked repository,
// read access for fetch and write access for push.
export function issuingHandler(
  host: GitHost,
  options: { ttlMs?: number; issued?: string[] } = {},
): CredentialHandler {
  return (_sessionId, body) => {
    const issued = host.issue(
      repoOf(body.repoUrl),
      body.operation === 'push' ? 'write' : 'read',
      options.ttlMs,
    );
    options.issued?.push(issued.token);
    return { status: 200, body: { requestId: body.requestId, ...issued } };
  };
}

// Runs git in a workspace the way an agent would: the worker's environment
// (which points at the git host) and no prompts.
export async function agentGit(
  cwd: string,
  ...args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await exec('git', args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '' },
      timeout: 60_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

// Every file under a directory, recursively.
export async function filesUnder(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) files.push(join(entry.parentPath, entry.name));
  }
  return files;
}

// Files under a directory whose bytes contain one of the values. A file
// that vanishes during the scan (a runner's temporary state file, renamed
// over the real one, which is scanned) holds nothing to find.
export async function filesContaining(dir: string, values: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const file of await filesUnder(dir)) {
    let bytes: Buffer;
    try {
      bytes = await readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (values.some((value) => bytes.includes(value))) found.push(file);
  }
  return found;
}

// Sends one raw request to a runner's tool socket, as its tools do, and
// returns the final answer (progress lines are skipped).
export function askRunner(dataDir: string, request: object): Promise<ToolResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect(join(dataDir, 'runner', 'tools.sock'));
    const chunks: Buffer[] = [];
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => {
      const lines = Buffer.concat(chunks).toString('utf8').trim().split('\n');
      resolve(JSON.parse(lines.at(-1) ?? '{}') as ToolResponse);
    });
  });
}
