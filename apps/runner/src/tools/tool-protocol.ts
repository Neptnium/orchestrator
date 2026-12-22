import type {
  ContextToolRequest,
  MemoryToolRequest,
  ResourceRequestInput,
  WorkerReportPayload,
} from '@app/protocol';

/*
 * The line protocol between the runner's tools and the runner over a Unix socket.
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

/**
 * Name of the merge command on the agent's `PATH` (`MERGE_TOOL_NAME` of the
 * protocol; this module has no dependency, a test checks they agree).
 */
export const MERGE_TOOL_NAME = 'orch-merge';

/**
 * How long the merge command waits for the runner, in milliseconds: the
 * server reads the pull request, its checks and reviews, then merges
 * (`MERGE_TIMEOUT_MS`, 30 s), plus a margin.
 */
export const MERGE_TOOL_WAIT_MS = 45_000;

/** Name of the artifact command on the agent's `PATH`. */
export const ARTIFACT_TOOL_NAME = 'orch-artifact';

/**
 * Name of the review submission command on the agent's `PATH`: the name the
 * server's review prompt gives the agent (`SUBMIT_REVIEW_TOOL` of the
 * server; the protocol package does not define it).
 */
export const SUBMIT_REVIEW_TOOL_NAME = 'submit_review';

/** Most bytes of one request line. */
export const MAX_TOOL_REQUEST_BYTES = 1024 * 1024;

/**
 * Most bytes of a review document `submit_review` takes: the largest review
 * the protocol allows (summary 10,000 code units; 100 comments, each a
 * 4,000-unit body and a 4,096-unit path), every code unit written with the
 * most JSON escaping (`\uXXXX`, 6 bytes), plus 512 KiB for the layout. A
 * larger document cannot be a valid review: the command refuses it, never
 * cuts it. (Literal numbers: this module has no dependency; a test checks
 * them against the protocol's constants.)
 */
export const MAX_REVIEW_DOCUMENT_BYTES = 6 * (10_000 + 100 * (4_000 + 4_096)) + 512 * 1024;

/**
 * Most bytes of a `submit-review` request line: the document as a JSON
 * string (escaping at most doubles a valid document), and the rest of the
 * request.
 */
export const MAX_SUBMIT_REVIEW_REQUEST_BYTES = 2 * MAX_REVIEW_DOCUMENT_BYTES + 4096;

/** Most bytes of one request line on the tool socket, whatever the tool. */
export const MAX_TOOL_LINE_BYTES = Math.max(
  MAX_TOOL_REQUEST_BYTES,
  MAX_SUBMIT_REVIEW_REQUEST_BYTES,
);

/** Most bytes of git's input the credential helper forwards. */
export const MAX_CREDENTIAL_INPUT_BYTES = 64 * 1024;

/** Upper bound for an approval window and provider retries, in milliseconds. */
export const RESOURCE_TOOL_WAIT_MS = 11 * 60_000;

/** Exit code of a tool when its command line is wrong. */
export const TOOL_EXIT_USAGE = 2;

/** Exit code of the pull request tool when the outcome is not known yet. */
export const TOOL_EXIT_PENDING = 3;

/**
 * How long the pull request tool waits for the runner to record its request
 * (`pull_request.requested`), in milliseconds: the runner first looks for a
 * push, for at most 30 s (`PUSH_DETECTION_TIMEOUT_MS`), then appends the
 * event.
 */
export const PULL_REQUEST_RECORD_WAIT_MS = 45_000;

/**
 * How long the pull request tool then waits for the answer, in
 * milliseconds: the runner's own wait from the moment it recorded the
 * request (`PULL_REQUEST_REQUEST_TIMEOUT_MS`, 60 s), plus a margin.
 */
export const PULL_REQUEST_ANSWER_WAIT_MS = 75_000;

/**
 * A line the runner may send before its answer. `recorded` starts the pull request
 * answer window. `permission` tells an orchestrator tool it is waiting for user approval.
 */
export interface ToolProgress {
  /** What happened. */
  progress: 'recorded' | 'permission';
}

/**
 * The runner's answer on standard error when a provider CLI asked for a
 * credential and the server refused it: `refused <code> [<reason>]`, the
 * server's refusal code and reason (no secret, no provider text).
 *
 * @param code - The server's refusal code (`GitCredentialErrorCode`).
 * @param reason - Its reason, when the server gave one.
 * @returns The line, with its newline.
 */
export function cliCredentialRefusal(code: string, reason?: string): string {
  return `refused ${code}${reason === undefined ? '' : ` ${reason}`}\n`;
}

/**
 * Reads {@link cliCredentialRefusal}'s line.
 *
 * @param stderr - What the runner answered on standard error.
 * @returns The code and reason, or null when the answer is no refusal line.
 */
export function parseCliCredentialRefusal(
  stderr: string,
): { code: string; reason?: string } | null {
  const match = /^refused ([a-z_]+)(?: ([a-z_]+))?\n?$/.exec(stderr.trim());
  if (match === null || match[1] === undefined) return null;
  return match[2] === undefined ? { code: match[1] } : { code: match[1], reason: match[2] };
}

/** A request of a tool to the runner. */
export type ToolRequest =
  | {
      /** Protocol version. */
      v: typeof TOOL_PROTOCOL_VERSION;
      /** Saves a workspace file as an artifact. */
      tool: 'artifact';
      /** Session that owns the file. */
      sessionId: string;
      /** Absolute path as resolved by the command. */
      path: string;
    }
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
      /** Checkout id from the session's immutable repository list. */
      repositoryId?: string;
      /** Read-only API credential for the provider's CLI. */
      cli?: 'github' | 'gitlab';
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
    }
  | {
      /** Protocol version, {@link TOOL_PROTOCOL_VERSION}. */
      v: typeof TOOL_PROTOCOL_VERSION;
      /**
       * Changes the session's own pull request (`gh pr edit`, `gh pr ready`,
       * `glab mr update`): the server refuses any other one.
       */
      tool: 'pull-request-edit';
      /** Session that asks. */
      sessionId: string;
      /** The pull request the command named; absent: the session's own. */
      number?: number;
      /** The URL it was named by, checked by the server against the session's own. */
      url?: string;
      /** The repository `--repo` named, checked by the server against the session's own. */
      repository?: string;
      /** New title. */
      title?: string;
      /** New description (Markdown). */
      body?: string;
      /** True: back to draft; false: ready for review. */
      draft?: boolean;
    }
  | {
      /** Protocol version, {@link TOOL_PROTOCOL_VERSION}. */
      v: typeof TOOL_PROTOCOL_VERSION;
      /** The review submission command. */
      tool: 'submit-review';
      /** Session that asks. */
      sessionId: string;
      /** The review, a JSON document as the agent wrote it; the runner parses and checks it. */
      document: string;
    }
  | {
      /** Protocol version. */
      v: typeof TOOL_PROTOCOL_VERSION;
      /** Records a worker's coordination state. */
      tool: 'report';
      /** Worker session making the report. */
      sessionId: string;
      /** Report and its idempotency key. */
      report: WorkerReportPayload;
    }
  | {
      /** Protocol version. */
      v: typeof TOOL_PROTOCOL_VERSION;
      /** An orchestrator command. */
      tool: 'orchestrator';
      /** Session that asks. */
      sessionId: string;
      /** Idempotency key, reused when the caller retries. */
      requestId: string;
      /** Operation and arguments, validated by the runner. */
      request: unknown;
    }
  | {
      /** Protocol version. */
      v: typeof TOOL_PROTOCOL_VERSION;
      /** The project memory command (`orch-memory`). */
      tool: 'memory';
      /** Session that asks; the server answers for its project only. */
      sessionId: string;
      /** Search, list or add, validated by the command and again by the runner. */
      request: MemoryToolRequest;
    }
  | {
      /** Protocol version. */
      v: typeof TOOL_PROTOCOL_VERSION;
      /** The organization context command (`orch-context`). */
      tool: 'context';
      /** Session that asks; the server answers for its project's scope only. */
      sessionId: string;
      /** List, read or search, validated by the command and again by the runner. */
      request: ContextToolRequest;
    }
  | {
      v: typeof TOOL_PROTOCOL_VERSION;
      tool: 'resources';
      sessionId: string;
      input: ResourceRequestInput | undefined;
    }
  | {
      /** Protocol version, {@link TOOL_PROTOCOL_VERSION}. */
      v: typeof TOOL_PROTOCOL_VERSION;
      /** The merge command. */
      tool: 'merge';
      /** Session that asks. */
      sessionId: string;
      /** Merge method; absent: the project's default. */
      method?: 'squash' | 'merge' | 'rebase';
      /** Head commit the agent expects; absent: the current head. */
      expectedHeadSha?: string;
    }
  | {
      /** Protocol version, {@link TOOL_PROTOCOL_VERSION}. */
      v: typeof TOOL_PROTOCOL_VERSION;
      /** The live-browser command. */
      tool: 'browser';
      /** Session whose browser the agent drives. */
      sessionId: string;
      /** Browser subcommand. */
      command: string;
      /** Arguments to the subcommand. */
      args: string[];
    };

/** The runner's answer: what the tool prints, and its exit code. */
export interface ToolResponse {
  /** Exit code of the tool. */
  exitCode: number;
  /** Text for the tool's standard output. */
  stdout: string;
  /** Text for the tool's standard error. */
  stderr: string;
  /** Base64-encoded screenshot, when requested by the browser tool. */
  file?: string;
}
