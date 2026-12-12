/*
 * The line protocol between the runner's tools (git's credential helper and
 * the pull request command, `tools.mjs`) and the runner, over a Unix socket.
 * One JSON request line, one JSON response line, then the connection
 * closes. This module has no dependency, so the tools' bundle stays small.
 */

/** Version of the tool protocol; a request carries it in `v`. */
export const TOOL_PROTOCOL_VERSION = 1;

/** Environment variable holding the runner's tool socket, in agent processes. */
export const RUNNER_SOCKET_ENV = 'ORCH_RUNNER_SOCKET';

/** Environment variable holding the session id, in agent processes. */
export const SESSION_ID_ENV = 'ORCH_SESSION_ID';

/** Name of the pull request command on the agent's `PATH`. */
export const PULL_REQUEST_TOOL_NAME = 'orch-pr';

/** Most bytes of one request line. */
export const MAX_TOOL_REQUEST_BYTES = 1024 * 1024;

/** Most bytes of git's input the credential helper forwards. */
export const MAX_CREDENTIAL_INPUT_BYTES = 64 * 1024;

/** Exit code of a tool when its command line is wrong. */
export const TOOL_EXIT_USAGE = 2;

/** Exit code of the pull request tool when the outcome is not known yet. */
export const TOOL_EXIT_PENDING = 3;

/** A request of a tool to the runner. */
export type ToolRequest =
  | {
      /** Protocol version, {@link TOOL_PROTOCOL_VERSION}. */
      v: typeof TOOL_PROTOCOL_VERSION;
      /** Git's credential helper. */
      tool: 'git-credential';
      /** Session the repository belongs to. */
      sessionId: string;
      /** `get`, `store` or `erase`, as git called the helper. */
      action: string;
      /** What git wrote to the helper's standard input. */
      input: string;
    }
  | {
      /** Protocol version, {@link TOOL_PROTOCOL_VERSION}. */
      v: typeof TOOL_PROTOCOL_VERSION;
      /** The pull request command. */
      tool: 'pull-request';
      /** Session that asks. */
      sessionId: string;
      /** Title of the pull request. */
      title: string;
      /** Description (Markdown); may be empty. */
      body: string;
      /** Whether to open it as a draft. */
      draft: boolean;
    };

/** The runner's answer: what the tool prints, and its exit code. */
export interface ToolResponse {
  /** Exit code of the tool. */
  exitCode: number;
  /** Text for the tool's standard output. */
  stdout: string;
  /** Text for the tool's standard error. */
  stderr: string;
}
