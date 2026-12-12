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
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { ask } from '../tools/tool-client.js';
import {
  RUNNER_SOCKET_ENV,
  SESSION_ID_ENV,
  TOOL_PROTOCOL_VERSION,
  TOOL_EXIT_USAGE,
  type ToolResponse,
} from '../tools/tool-protocol.js';

/** Largest answer the command reads, in bytes (a screenshot travels in it). */
const MAX_AGENT_REPLY_BYTES = 48 * 1024 * 1024;

/** How long the command waits for the runner's answer, in milliseconds. */
const AGENT_REPLY_TIMEOUT_MS = 120_000;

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
  const sessionId = env[SESSION_ID_ENV];
  const path = env[RUNNER_SOCKET_ENV];
  if (!sessionId || !path) {
    io.stderr('orch-browser: run this command inside an attached session\n');
    return TOOL_EXIT_USAGE;
  }
  let reply: ToolResponse;
  try {
    reply = await ask(
      path,
      { v: TOOL_PROTOCOL_VERSION, tool: 'browser', sessionId, command, args },
      { firstMs: AGENT_REPLY_TIMEOUT_MS, maxReplyBytes: MAX_AGENT_REPLY_BYTES },
    );
  } catch (error) {
    io.stderr(
      `orch-browser: Cannot reach the runner or read its answer: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return TOOL_EXIT_USAGE;
  }
  if (reply.exitCode !== 0) {
    io.stderr(`${reply.stderr.trimEnd()}\n`);
    return reply.exitCode;
  }
  let output = reply.stdout.trimEnd();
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
