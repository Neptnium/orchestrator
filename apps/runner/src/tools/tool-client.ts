import { connect } from 'node:net';
import type { ToolProgress, ToolRequest, ToolResponse } from './tool-protocol.js';

/*
 * The client side of the tool socket, used by the tools' entry point
 * (`main.ts`). Node built-ins only.
 */

/** How long {@link ask} waits. */
export interface AskWaits {
  /** From the connection to the answer, or to the first progress line. */
  firstMs: number;
  /** From each progress line to the answer; null suspends the deadline, absent uses `firstMs`. */
  afterProgressMs?: number | null;
}

/**
 * Sends one request to the runner and reads its answer.
 *
 * @remarks
 * The runner may send progress lines ({@link ToolProgress}) before its
 * answer, the last line. Each one restarts the deadline with
 * `afterProgressMs`: the pull request tool's answer window starts when the
 * runner recorded the request, not when the tool connected.
 *
 * @param socketPath - The runner's tool socket.
 * @param request - The request.
 * @param waits - How long to wait.
 * @returns The answer.
 * @throws Error when the runner cannot be reached or does not answer in time.
 */
export function ask(
  socketPath: string,
  request: ToolRequest,
  waits: AskWaits,
): Promise<ToolResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let pending = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (outcome: ToolResponse | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };
    const arm = (ms: number | null): void => {
      clearTimeout(timer);
      if (ms === null) return;
      timer = setTimeout(() => {
        settle(new Error('the runner did not answer in time'));
      }, ms);
    };
    arm(waits.firstMs);
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      pending += chunk;
      for (let newline = pending.indexOf('\n'); newline !== -1; newline = pending.indexOf('\n')) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        let message: Partial<ToolResponse & ToolProgress>;
        try {
          message = JSON.parse(line) as Partial<ToolResponse & ToolProgress>;
        } catch {
          settle(new Error('invalid answer'));
          return;
        }
        if (typeof message.exitCode === 'number') {
          settle(message as ToolResponse);
          return;
        }
        if (message.progress !== undefined) {
          arm(waits.afterProgressMs === undefined ? waits.firstMs : waits.afterProgressMs);
        }
      }
    });
    socket.on('error', (error) => {
      settle(error);
    });
    socket.on('end', () => {
      settle(new Error('the runner closed the connection without an answer'));
    });
  });
}

/**
 * Reads standard input to its end, up to a limit.
 *
 * @param limit - Most bytes kept.
 * @returns The text read.
 */
export async function readStdin(limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = chunk as Buffer;
    if (size < limit) chunks.push(buffer.subarray(0, limit - size));
    size += buffer.length;
  }
  return Buffer.concat(chunks).toString('utf8');
}
