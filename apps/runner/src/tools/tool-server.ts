import { chmod, mkdir, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import {
  GitShaSchema,
  ContextToolRequestSchema,
  IdSchema,
  MemoryToolRequestSchema,
  MergeMethodSchema,
  ResourceRequestInputSchema,
  WorkerReportPayloadSchema,
} from '@app/protocol';
import { z } from 'zod';
import { errorMessage, type Logger } from '../log.js';
import { GIT_CREDENTIAL_ACTIONS } from '../git/credential-broker.js';
import {
  MAX_CREDENTIAL_INPUT_BYTES,
  MAX_REVIEW_DOCUMENT_BYTES,
  MAX_TOOL_LINE_BYTES,
  MAX_TOOL_REQUEST_BYTES,
  TOOL_EXIT_USAGE,
  TOOL_PROTOCOL_VERSION,
  type ToolProgress,
  type ToolResponse,
} from './tool-protocol.js';

/** How long a connection may take to send its request line, in milliseconds. */
export const TOOL_REQUEST_READ_TIMEOUT_MS = 10_000;

/** Schema of a tool request, as the runner reads it. */
export const ToolRequestSchema = z.discriminatedUnion('tool', [
  z.object({
    v: z.literal(TOOL_PROTOCOL_VERSION),
    tool: z.literal('artifact'),
    sessionId: IdSchema,
    path: z.string().min(1).max(MAX_TOOL_REQUEST_BYTES),
  }),
  z.object({
    v: z.literal(TOOL_PROTOCOL_VERSION),
    tool: z.literal('git-credential'),
    sessionId: IdSchema,
    action: z.enum(GIT_CREDENTIAL_ACTIONS),
    input: z.string().max(MAX_CREDENTIAL_INPUT_BYTES),
    repositoryId: IdSchema.optional(),
    cli: z.enum(['github', 'gitlab']).optional(),
  }),
  z.object({
    v: z.literal(TOOL_PROTOCOL_VERSION),
    tool: z.literal('pull-request'),
    sessionId: IdSchema,
    // Generous bounds: the session checks the protocol's limits and says which one.
    title: z.string().max(100_000),
    body: z.string().max(MAX_TOOL_REQUEST_BYTES),
    draft: z.boolean(),
  }),
  z.object({
    v: z.literal(TOOL_PROTOCOL_VERSION),
    tool: z.literal('pull-request-edit'),
    sessionId: IdSchema,
    number: z.int().min(1).optional(),
    url: z.string().max(2000).optional(),
    repository: z.string().max(500).optional(),
    // Generous bounds: the server checks the protocol's limits and says which one.
    title: z.string().max(100_000).optional(),
    body: z.string().max(MAX_TOOL_REQUEST_BYTES).optional(),
    draft: z.boolean().optional(),
  }),
  z.object({
    v: z.literal(TOOL_PROTOCOL_VERSION),
    tool: z.literal('submit-review'),
    sessionId: IdSchema,
    // The session parses the document and says what is wrong with it.
    document: z.string().max(MAX_REVIEW_DOCUMENT_BYTES),
  }),
  z.object({
    v: z.literal(TOOL_PROTOCOL_VERSION),
    tool: z.literal('report'),
    sessionId: IdSchema,
    report: WorkerReportPayloadSchema,
  }),
  z.object({
    v: z.literal(TOOL_PROTOCOL_VERSION),
    tool: z.literal('orchestrator'),
    sessionId: IdSchema,
    requestId: z.string().max(100),
    request: z.unknown(),
  }),
  z.object({
    v: z.literal(TOOL_PROTOCOL_VERSION),
    tool: z.literal('memory'),
    sessionId: IdSchema,
    request: MemoryToolRequestSchema,
  }),
  z.object({
    v: z.literal(TOOL_PROTOCOL_VERSION),
    tool: z.literal('context'),
    sessionId: IdSchema,
    request: ContextToolRequestSchema,
  }),
  z.object({
    v: z.literal(TOOL_PROTOCOL_VERSION),
    tool: z.literal('resources'),
    sessionId: IdSchema,
    input: ResourceRequestInputSchema.optional(),
  }),
  z.object({
    v: z.literal(TOOL_PROTOCOL_VERSION),
    tool: z.literal('merge'),
    sessionId: IdSchema,
    method: MergeMethodSchema.optional(),
    expectedHeadSha: GitShaSchema.optional(),
  }),
  z.object({
    v: z.literal(TOOL_PROTOCOL_VERSION),
    tool: z.literal('browser'),
    sessionId: IdSchema,
    command: z.string().min(1).max(80),
    args: z.array(z.string().max(20_000)).max(16),
  }),
]);

/** A validated tool request. */
export type ParsedToolRequest = z.infer<typeof ToolRequestSchema>;

/**
 * Answers a validated tool request. `progress` sends a progress line before
 * the answer ({@link ToolProgress}).
 */
export type ToolHandler = (
  request: ParsedToolRequest,
  progress: (event: ToolProgress['progress']) => void,
  signal: AbortSignal,
) => Promise<ToolResponse>;

/**
 * The runner's tool socket: a Unix socket on which each tool sends one
 * request line.
 *
 * @remarks
 * The socket is created with mode 0600 in the runner's data directory, so
 * only the sandbox's user (and root) can connect. Every process of that
 * user can, the agent included: the tools exist for it. A request names
 * its session, and the runner answers only for a session it runs.
 */
export class ToolServer {
  private readonly sockets = new Set<Socket>();

  private constructor(
    private readonly server: Server,
    /** Path of the socket. */
    readonly path: string,
  ) {}

  /**
   * Listens on a Unix socket, replacing a stale one left by an earlier
   * process.
   *
   * @param path - Socket path.
   * @param handler - Answers each request.
   * @param log - Logger.
   * @returns The listening server.
   * @throws Error when the socket cannot be created.
   */
  static async listen(path: string, handler: ToolHandler, log: Logger): Promise<ToolServer> {
    await mkdir(dirname(path), { recursive: true });
    await rm(path, { force: true });
    const server = createServer();
    const tools = new ToolServer(server, path);
    server.on('connection', (socket) => {
      tools.serve(socket, handler, log);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (error) => {
      log.error('Tool socket failed', { error: errorMessage(error) });
    });
    await chmod(path, 0o600);
    return tools;
  }

  /**
   * Stops listening, drops open connections and removes the socket.
   *
   * @returns Resolves once closed.
   */
  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve();
      });
    });
    await rm(this.path, { force: true });
  }

  private serve(socket: Socket, handler: ToolHandler, log: Logger): void {
    this.sockets.add(socket);
    const disconnected = new AbortController();
    socket.on('close', () => {
      this.sockets.delete(socket);
      disconnected.abort();
    });
    // A tool that disconnects early must not crash the runner.
    socket.on('error', () => undefined);
    socket.setTimeout(TOOL_REQUEST_READ_TIMEOUT_MS, () => socket.destroy());
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const reply = (response: ToolResponse): void => {
      if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
    };
    socket.on('data', (chunk: Buffer) => {
      if (done) return;
      const newline = chunk.indexOf(0x0a);
      const part = newline === -1 ? chunk : chunk.subarray(0, newline);
      size += part.length;
      if (size > MAX_TOOL_LINE_BYTES) {
        done = true;
        reply({ exitCode: TOOL_EXIT_USAGE, stdout: '', stderr: 'Request too large\n' });
        return;
      }
      chunks.push(part);
      if (newline === -1) return;
      done = true;
      // Answering can take a while (a pull request waits for the server).
      socket.setTimeout(0);
      let request: ParsedToolRequest;
      try {
        request = ToolRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reply({ exitCode: TOOL_EXIT_USAGE, stdout: '', stderr: 'Invalid tool request\n' });
        return;
      }
      const progress = (event: ToolProgress['progress']): void => {
        if (!socket.destroyed) socket.write(`${JSON.stringify({ progress: event })}\n`);
      };
      handler(request, progress, disconnected.signal).then(reply, (error: unknown) => {
        log.error('Tool request failed', { tool: request.tool, error: errorMessage(error) });
        reply({ exitCode: 1, stdout: '', stderr: 'The runner could not answer\n' });
      });
    });
  }
}
