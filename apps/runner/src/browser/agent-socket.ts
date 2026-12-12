import { chmod, mkdir, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { errorMessage, type Logger } from '../log.js';
import {
  MAX_AGENT_REQUEST_BYTES,
  type AgentBrowserReply,
  type AgentBrowserRequest,
} from './cli.js';

/** How long a client may take to send its request line, in milliseconds. */
const REQUEST_TIMEOUT_MS = 10_000;

/** Most arguments a request carries. */
const MAX_REQUEST_ARGS = 16;

/**
 * Longest socket path used as is, in bytes. A Unix socket address holds 104
 * bytes on macOS and 108 on Linux, including its final zero.
 */
const MAX_SOCKET_PATH_BYTES = 100;

/**
 * Returns where the runner listens for the commands of its sandbox's agents.
 *
 * @remarks
 * In a sandbox: `/data/runner/browser.sock`, on the volume, next to the
 * session buffers. A data directory too deep for a socket address (a test's
 * temporary directory) gets a short name in the temporary directory instead,
 * derived from the data directory so two runners never share it.
 *
 * @param dataDir - Runner data directory.
 * @returns The socket path.
 */
export function agentSocketPath(dataDir: string): string {
  const path = join(dataDir, 'runner', 'browser.sock');
  if (Buffer.byteLength(path) <= MAX_SOCKET_PATH_BYTES) return path;
  const digest = createHash('sha256').update(dataDir).digest('hex').slice(0, 16);
  return join(tmpdir(), `orch-browser-${digest}.sock`);
}

/** What an {@link AgentSocket} needs. */
export interface AgentSocketOptions {
  /** Path to listen on ({@link agentSocketPath}). */
  path: string;
  /** Runs one request and returns its answer; it must not throw. */
  handle: (request: AgentBrowserRequest) => Promise<AgentBrowserReply>;
  /** Logger. */
  log: Logger;
}

/**
 * The Unix socket the `orch-browser` command talks to: one JSON line in, one
 * JSON line out, then the connection closes.
 *
 * @remarks
 * A file in the sandbox, mode 0600: only processes of the sandbox's user (the
 * agent and its tools) can connect. Nothing listens on the network, and a web
 * page cannot open a Unix socket. It is the smallest local channel for agent
 * commands; a later command of the runner can share it.
 */
export class AgentSocket {
  private server: Server | null = null;
  private readonly connections = new Set<Socket>();

  /**
   * Creates a closed socket; call {@link AgentSocket.listen}.
   *
   * @param options - Path, request handler and logger.
   */
  constructor(private readonly options: AgentSocketOptions) {}

  /** Path the socket listens on. */
  get path(): string {
    return this.options.path;
  }

  /**
   * Starts listening, replacing a socket file a previous process left.
   *
   * @throws Error when the path cannot be created or listened on.
   */
  async listen(): Promise<void> {
    const { path } = this.options;
    await mkdir(dirname(path), { recursive: true });
    await rm(path, { force: true });
    const server = createServer((socket) => {
      this.serve(socket);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (error) => {
      this.options.log.warn('Agent socket error', { error: error.message });
    });
    await chmod(path, 0o600);
    this.server = server;
  }

  /** Stops listening, closes open connections and removes the socket file. */
  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of this.connections) socket.destroy();
    this.connections.clear();
    if (server !== null) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
    await rm(this.options.path, { force: true }).catch(() => undefined);
  }

  /**
   * Reads one request line from a connection, runs it and writes the answer.
   *
   * @param socket - The connection.
   */
  private serve(socket: Socket): void {
    this.connections.add(socket);
    const chunks: Buffer[] = [];
    let size = 0;
    let handled = false;
    const answer = (reply: AgentBrowserReply): void => {
      if (socket.destroyed) return;
      socket.end(`${JSON.stringify(reply)}\n`);
    };
    socket.setTimeout(REQUEST_TIMEOUT_MS, () => {
      if (!handled) socket.destroy();
    });
    socket.on('error', () => undefined);
    socket.once('close', () => {
      this.connections.delete(socket);
    });
    socket.on('data', (chunk: Buffer) => {
      if (handled) return;
      size += chunk.byteLength;
      if (size > MAX_AGENT_REQUEST_BYTES) {
        handled = true;
        answer({ ok: false, output: 'The command line is too long' });
        return;
      }
      chunks.push(chunk);
      const end = chunk.indexOf(0x0a);
      if (end === -1) return;
      handled = true;
      socket.setTimeout(0);
      const request = parseRequest(Buffer.concat(chunks).toString('utf8').split('\n', 1)[0] ?? '');
      if (request === null) {
        answer({ ok: false, output: 'The runner did not understand the command' });
        return;
      }
      this.options.handle(request).then(answer, (error: unknown) => {
        this.options.log.error('Agent command failed', { error: errorMessage(error) });
        answer({ ok: false, output: 'The command failed in the runner' });
      });
    });
  }
}

/**
 * Reads a request line.
 *
 * @param line - One line of JSON.
 * @returns The request, or null when the line is not one.
 */
function parseRequest(line: string): AgentBrowserRequest | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object') return null;
  const { session, command, args } = value as Record<string, unknown>;
  if (typeof command !== 'string' || command === '' || command.length > 64) return null;
  if (!Array.isArray(args) || args.length > MAX_REQUEST_ARGS) return null;
  if (!args.every((item): item is string => typeof item === 'string')) return null;
  if (session !== undefined && (typeof session !== 'string' || session.length > 64)) return null;
  return { ...(session === undefined ? {} : { session }), command, args };
}
