/**
 * The `orch-browser` command: how an agent drives the browser of its sandbox.
 *
 * It only carries words: it sends its arguments to the runner over a Unix
 * socket and prints the answer. The runner owns the browser and decides what
 * each command does (`agent-tool.ts`). This file imports nothing but Node
 * built-ins: it is bundled alone into the executable the sandbox image puts
 * on the `PATH`.
 *
 * @packageDocumentation
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/** Environment variable with the path of the runner's socket for agent commands. */
export const BROWSER_SOCKET_ENV = 'ORCH_BROWSER_SOCKET';

/** Environment variable with the id of the session the agent works for. */
export const BROWSER_SESSION_ENV = 'ORCH_BROWSER_SESSION';

/** Socket used when the environment names none: the runner's place in a sandbox. */
export const DEFAULT_AGENT_SOCKET = '/data/runner/browser.sock';

/** Largest request line the runner reads, in bytes. */
export const MAX_AGENT_REQUEST_BYTES = 64 * 1024;

/** Largest answer the command reads, in bytes (a screenshot travels in it). */
export const MAX_AGENT_REPLY_BYTES = 48 * 1024 * 1024;

/** How long the command waits for the runner's answer, in milliseconds. */
export const AGENT_REPLY_TIMEOUT_MS = 120_000;

/** A request of the command: one JSON line on the runner's socket. */
export interface AgentBrowserRequest {
  /** Session whose browser is meant; absent: the sandbox's only session. */
  session?: string;
  /** Subcommand, for example `open`. */
  command: string;
  /** Its arguments, in order. */
  args: string[];
}

/** The runner's answer: one JSON line. */
export interface AgentBrowserReply {
  /** Whether the command did what was asked. */
  ok: boolean;
  /** Text for the agent: printed on stdout when `ok`, on stderr otherwise. */
  output: string;
  /** A file the command produced (a screenshot), base64; the command writes it. */
  file?: string;
}

/** What the command prints for `--help`: also the description to give an agent. */
export const BROWSER_TOOL_HELP = `orch-browser: drive the browser of this sandbox. The user watches it live.

Usage: orch-browser <command> [arguments]

  open <url>               Open an address (starts the browser if needed).
                           "localhost:3000" and "example.com" work too.
  click <selector>         Click an element. A CSS selector, or text=<label>
                           for a link or button by its visible text.
  type <selector> <text>   Replace the content of a field with text.
  press <key>              Press a key: Enter, Tab, Escape, Backspace, Delete,
                           Space, ArrowUp, ArrowDown, ArrowLeft, ArrowRight,
                           Home, End, PageUp, PageDown, or one character.
  text [selector]          Print the visible text of the page, or of an element.
  wait <selector> [secs]   Wait until an element exists (10 s by default).
  scroll <where>           up, down, top, bottom, or a number of pixels.
  eval <javascript>        Run an expression in the page and print its value.
  screenshot [file]        Save a PNG of the page and print its path.
  back | forward | reload  Move in the page's history, or load it again.
  status                   Print the address and title of the page shown.
  close                    Close the browser.

One browser per session, one page shown. A command that acts on the page
prints the page it ends on. Exit status: 0 done, 1 the command failed, 2 the
runner cannot be reached or the command was not understood.
`;

/** Where the command writes, and where relative paths start. */
export interface CliIo {
  /** Writes to standard output. */
  stdout: (text: string) => void;
  /** Writes to standard error. */
  stderr: (text: string) => void;
  /** Directory relative file arguments are resolved from. */
  cwd: string;
}

/**
 * Sends one request to the runner and reads its answer.
 *
 * @param path - Path of the runner's socket.
 * @param request - The request.
 * @param timeoutMs - Longest to wait for the answer.
 * @returns The runner's answer.
 * @throws Error when the socket cannot be reached, the answer does not come
 *   in time, is too large or is not an answer.
 */
export function requestAgentSocket(
  path: string,
  request: AgentBrowserRequest,
  timeoutMs = AGENT_REPLY_TIMEOUT_MS,
): Promise<AgentBrowserReply> {
  return new Promise((resolveReply, reject) => {
    const socket = connect(path);
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error: Error | null, reply?: AgentBrowserReply): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error !== null || reply === undefined) reject(error ?? new Error('No answer'));
      else resolveReply(reply);
    };
    const timer = setTimeout(() => {
      finish(new Error(`The runner did not answer within ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    socket.once('connect', () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > MAX_AGENT_REPLY_BYTES) {
        finish(new Error('The answer of the runner is too large'));
        return;
      }
      chunks.push(chunk);
    });
    socket.once('error', (error) => {
      finish(new Error(`Cannot reach the runner at ${path}: ${error.message}`));
    });
    socket.once('end', () => {
      let reply: unknown;
      try {
        reply = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        finish(new Error('The runner sent an answer that is not JSON'));
        return;
      }
      if (!isReply(reply)) {
        finish(new Error('The runner sent an answer this command does not understand'));
        return;
      }
      finish(null, reply);
    });
  });
}

/**
 * Tells whether a decoded value is an answer of the runner.
 *
 * @param value - Decoded JSON.
 * @returns True when it has the fields of {@link AgentBrowserReply}.
 */
function isReply(value: unknown): value is AgentBrowserReply {
  if (value === null || typeof value !== 'object') return false;
  const { ok, output, file } = value as Record<string, unknown>;
  return (
    typeof ok === 'boolean' &&
    typeof output === 'string' &&
    (file === undefined || typeof file === 'string')
  );
}

/**
 * Runs the command.
 *
 * @param argv - Arguments after the program name.
 * @param env - Environment: the socket and the session come from it.
 * @param io - Where to write and where relative paths start.
 * @returns The exit status: 0 done, 1 the command failed, 2 the runner cannot
 *   be reached or the command line was not understood.
 */
export async function runCli(argv: string[], env: NodeJS.ProcessEnv, io: CliIo): Promise<number> {
  const [command, ...args] = argv;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    io.stdout(BROWSER_TOOL_HELP);
    return 0;
  }
  if (command.startsWith('-')) {
    io.stderr(`orch-browser: unknown option ${command}. Try: orch-browser --help\n`);
    return 2;
  }
  // The runner produces the picture; this command writes it where the agent asked.
  let target: string | null = null;
  if (command === 'screenshot') {
    target = resolve(io.cwd, args.shift() ?? join(tmpdir(), `orch-browser-${Date.now()}.png`));
  }
  const session = env[BROWSER_SESSION_ENV];
  const path = env[BROWSER_SOCKET_ENV];
  let reply: AgentBrowserReply;
  try {
    reply = await requestAgentSocket(
      path === undefined || path === '' ? DEFAULT_AGENT_SOCKET : path,
      {
        ...(session === undefined || session === '' ? {} : { session }),
        command,
        args,
      },
    );
  } catch (error) {
    io.stderr(`orch-browser: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  if (!reply.ok) {
    io.stderr(`${reply.output.trimEnd()}\n`);
    return 1;
  }
  let output = reply.output.trimEnd();
  if (target !== null && reply.file !== undefined) {
    try {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, Buffer.from(reply.file, 'base64'));
    } catch (error) {
      io.stderr(
        `orch-browser: cannot write ${target}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
    output = `${output}\nSaved to ${target}`;
  }
  io.stdout(`${output}\n`);
  return 0;
}
