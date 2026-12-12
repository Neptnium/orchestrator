import { readFile, stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { ask } from './tool-client.js';
import {
  MAX_REVIEW_DOCUMENT_BYTES,
  RUNNER_SOCKET_ENV,
  SESSION_ID_ENV,
  SUBMIT_REVIEW_TOOL_NAME,
  TOOL_EXIT_USAGE,
  TOOL_PROTOCOL_VERSION,
} from './tool-protocol.js';

/*
 * The review submission command (`submit_review` on the agent's `PATH`),
 * client side: reads the review document and relays it to the runner, which
 * checks it and writes `review.submitted`. Node built-ins only: the runner,
 * not this process, decides what a call may do.
 */

/** How long the command waits for the runner (it checks paths with git, then appends the event). */
const SUBMIT_REVIEW_WAIT_MS = 60_000;

/** What `submit_review --help` prints: the whole contract an agent needs. */
export const SUBMIT_REVIEW_USAGE = `Usage: ${SUBMIT_REVIEW_TOOL_NAME} --file <review.json | ->

Submits the result of this review, once, during the review turn. The review
is one JSON document, read from a file or, with "-", from standard input:

  {"verdict": "...", "summary": "...", "comments": [{"path": "...", "line": 1, "severity": "...", "body": "..."}]}

  verdict   "approved" or "changes_requested"
  summary   what you concluded, Markdown; may be empty ("")
  comments  a list, may be empty; each comment has:
    path      file relative to the repository root, a file of the reviewed commit
    line      1-based line in the reviewed commit, or null for the whole file
    severity  "blocking" (must be fixed before merging), "suggestion" or "nit"
    body      what to change and why, Markdown

An approval has no blocking comment. Limits: summary 10000 characters, at
most 100 comments, each body 4000 characters. Unknown fields are refused.

Example:

  ${SUBMIT_REVIEW_TOOL_NAME} --file - <<'EOF'
  {"verdict": "changes_requested",
   "summary": "Works, but the retry loop never stops.",
   "comments": [
     {"path": "src/retry.ts", "line": 12, "severity": "blocking",
      "body": "The loop has no upper bound; stop after 3 attempts."},
     {"path": "README.md", "line": null, "severity": "nit",
      "body": "Mention the new option."}
   ]}
  EOF

Exit codes: 0 submitted; 1 refused (not a review turn, or already submitted);
2 wrong usage or an invalid review: the message lists the problems found; fix
the document and run the command again.
`;

/**
 * The review submission command: `submit_review --file <path|->`.
 *
 * @param args - Arguments after the tool's name.
 * @returns The exit code the runner chose, or `TOOL_EXIT_USAGE`.
 */
export async function submitReview(args: string[]): Promise<number> {
  let values: { file?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args,
      options: { file: { type: 'string', short: 'f' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: false,
      strict: true,
    }));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n\n${SUBMIT_REVIEW_USAGE}`,
    );
    return TOOL_EXIT_USAGE;
  }
  if (values.help === true) {
    process.stdout.write(SUBMIT_REVIEW_USAGE);
    return 0;
  }
  if (values.file === undefined) {
    process.stderr.write(SUBMIT_REVIEW_USAGE);
    return TOOL_EXIT_USAGE;
  }
  const socketPath = process.env[RUNNER_SOCKET_ENV] ?? '';
  const sessionId = process.env[SESSION_ID_ENV] ?? '';
  if (socketPath === '' || sessionId === '') {
    process.stderr.write(
      `${SUBMIT_REVIEW_TOOL_NAME}: not running in a session (${SESSION_ID_ENV} and ${RUNNER_SOCKET_ENV} are not set)\n`,
    );
    return TOOL_EXIT_USAGE;
  }
  let document: string | null;
  try {
    document = await readDocument(values.file);
  } catch (error) {
    process.stderr.write(
      `${SUBMIT_REVIEW_TOOL_NAME}: cannot read ${values.file}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return TOOL_EXIT_USAGE;
  }
  if (document === null) {
    process.stderr.write(
      `${SUBMIT_REVIEW_TOOL_NAME}: the review is larger than ${String(MAX_REVIEW_DOCUMENT_BYTES)} bytes, more than any valid review needs; it was not submitted\n`,
    );
    return TOOL_EXIT_USAGE;
  }
  try {
    const answer = await ask(
      socketPath,
      { v: TOOL_PROTOCOL_VERSION, tool: 'submit-review', sessionId, document },
      { firstMs: SUBMIT_REVIEW_WAIT_MS },
    );
    process.stdout.write(answer.stdout);
    process.stderr.write(answer.stderr);
    return answer.exitCode;
  } catch (error) {
    process.stderr.write(
      `${SUBMIT_REVIEW_TOOL_NAME}: no answer from the runner (${error instanceof Error ? error.message : String(error)})\n`,
    );
    return 1;
  }
}

/**
 * Reads the review document, whole or not at all.
 *
 * @param file - A path, or `-` for standard input.
 * @returns The document, or null when it is larger than
 *   `MAX_REVIEW_DOCUMENT_BYTES` (it is never cut).
 * @throws Error when the file cannot be read or is not a regular file.
 */
async function readDocument(file: string): Promise<string | null> {
  if (file !== '-') {
    const info = await stat(file);
    if (!info.isFile()) throw new Error('not a regular file');
    if (info.size > MAX_REVIEW_DOCUMENT_BYTES) return null;
    const text = await readFile(file, 'utf8');
    // The file may have grown since.
    return Buffer.byteLength(text) > MAX_REVIEW_DOCUMENT_BYTES ? null : text;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_REVIEW_DOCUMENT_BYTES) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
