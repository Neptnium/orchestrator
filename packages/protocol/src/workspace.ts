import { z } from 'zod';
import { IdSchema } from './common.js';

/*
 * The workspace RPC: the files panel asks the runner, over the existing
 * WebSocket, to list a directory, read a file or summarise the git state of
 * a session's workspace. Request and response, never events: nothing of it
 * enters the session log. The server forwards each REST call as one
 * `workspace.request` and answers with the runner's `workspace.response`.
 *
 * Paths are relative to the session's workspace root (the `workdir` of
 * `session.ready`), in a normalized POSIX form the schema checks, so a path
 * that leaves the workspace cannot even be expressed: no leading `/`, no
 * `.` or `..` segment, no empty segment, no backslash, no NUL. The runner
 * also refuses to follow a symbolic link out of the workspace
 * (`outside_workspace`).
 */

/** Longest workspace path, in UTF-16 code units. */
export const MAX_WORKSPACE_PATH_LENGTH = 4096;

/** Longest single path segment (file or directory name), in UTF-16 code units. */
export const MAX_WORKSPACE_NAME_LENGTH = 255;

/**
 * Segments a workspace path never contains: `.` and `..` (they would let a
 * path leave or alias the workspace), and `.git` (the repository's own
 * metadata, which can hold credentials in its config; the files panel never
 * shows it).
 */
export const FORBIDDEN_WORKSPACE_SEGMENTS: readonly string[] = ['.', '..', '.git'];

/**
 * Tells whether a string is one valid path segment.
 *
 * @param segment - Candidate file or directory name.
 * @returns True when it is non-empty, at most {@link MAX_WORKSPACE_NAME_LENGTH}
 *   long, has no `/`, `\` or NUL and is not one of
 *   {@link FORBIDDEN_WORKSPACE_SEGMENTS}.
 */
export function isWorkspaceSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment.length <= MAX_WORKSPACE_NAME_LENGTH &&
    !/[/\\\0]/.test(segment) &&
    !FORBIDDEN_WORKSPACE_SEGMENTS.includes(segment)
  );
}

/**
 * Tells whether a string is a normalized workspace path.
 *
 * @remarks
 * `''` is the workspace root. Any other path is one or more valid segments
 * ({@link isWorkspaceSegment}) joined by single `/`, without a leading or
 * trailing `/`. The check is purely lexical: it never touches a file system.
 *
 * @param path - Candidate path.
 * @returns True for a normalized path inside the workspace.
 */
export function isWorkspacePath(path: string): boolean {
  if (path === '') return true;
  if (path.length > MAX_WORKSPACE_PATH_LENGTH) return false;
  return path.split('/').every(isWorkspaceSegment);
}

/**
 * Schema of a workspace path: `''` for the root, else a normalized relative
 * POSIX path (see {@link isWorkspacePath}).
 *
 * @remarks
 * Invalid paths are rejected, never normalized: two valid paths are equal
 * exactly when they name the same entry, so they can serve as keys. Turn an
 * agent's path into one with {@link toWorkspacePath}.
 */
export const WorkspacePathSchema = z
  .string()
  .max(MAX_WORKSPACE_PATH_LENGTH)
  .refine(isWorkspacePath, 'Invalid workspace path');

/** A normalized workspace path, see {@link WorkspacePathSchema}. */
export type WorkspacePath = z.infer<typeof WorkspacePathSchema>;

/** Schema of a workspace path that names an entry: like {@link WorkspacePathSchema}, without the root. */
export const WorkspaceEntryPathSchema = z
  .string()
  .min(1)
  .max(MAX_WORKSPACE_PATH_LENGTH)
  .refine(isWorkspacePath, 'Invalid workspace path');

/** Schema of a file or directory name inside a listing: one path segment. */
export const WorkspaceEntryNameSchema = z
  .string()
  .min(1)
  .max(MAX_WORKSPACE_NAME_LENGTH)
  .refine(isWorkspaceSegment, 'Invalid file name');

/**
 * Converts a path an agent or a tool reported into a workspace path.
 *
 * @remarks
 * Accepts an absolute path under `workdir` (the workspace root itself gives
 * `''`) or a path relative to it. Empty and `.` segments and a trailing `/`
 * are dropped; a `..` segment, a backslash, a `.git` segment or an absolute
 * path outside `workdir` give null. Used to link the paths of tool calls
 * (which are often absolute) to the files panel.
 *
 * @param path - Path as reported, absolute or relative.
 * @param workdir - Absolute path of the workspace root (`session.ready.workdir`).
 * @returns The workspace path, or null when the path is not inside the workspace.
 */
export function toWorkspacePath(path: string, workdir: string): WorkspacePath | null {
  const root = workdir.replace(/\/+$/, '');
  let relative = path;
  if (path.startsWith('/')) {
    if (root === '' || !root.startsWith('/')) return null;
    if (path === root) return '';
    if (!path.startsWith(`${root}/`)) return null;
    relative = path.slice(root.length + 1);
  }
  const segments = relative.split('/').filter((segment) => segment !== '' && segment !== '.');
  const result = segments.join('/');
  return isWorkspacePath(result) ? result : null;
}

/**
 * Joins a directory path and an entry name.
 *
 * @param directory - Workspace path of the directory (`''` for the root).
 * @param name - Entry name, one segment.
 * @returns The entry's workspace path.
 * @throws Error when `directory` is not a workspace path or `name` not a segment.
 */
export function joinWorkspacePath(directory: WorkspacePath, name: string): WorkspacePath {
  if (!isWorkspacePath(directory) || !isWorkspaceSegment(name)) {
    throw new Error('Invalid workspace path or name');
  }
  const joined = directory === '' ? name : `${directory}/${name}`;
  if (joined.length > MAX_WORKSPACE_PATH_LENGTH) throw new Error('Workspace path too long');
  return joined;
}

/**
 * Returns the parent directory of a workspace path.
 *
 * @param path - Workspace path.
 * @returns The parent's path (`''` for a top-level entry), or null for the root.
 */
export function parentWorkspacePath(path: WorkspacePath): WorkspacePath | null {
  if (path === '') return null;
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

/** Most entries one listing returns; a larger directory is cut (`truncated: true`). */
export const MAX_WORKSPACE_LIST_ENTRIES = 1000;

/**
 * Largest number of bytes one read returns (512 KiB), and the default.
 *
 * @remarks
 * Even if every byte became a six-character JSON escape, the response stays
 * far below the server's frame limit (`MAX_FRAME_BYTES`).
 */
export const MAX_WORKSPACE_READ_BYTES = 512 * 1024;

/**
 * How long the server waits for a `workspace.response`, in milliseconds.
 * Then the REST call fails with `timeout` and a late response is dropped.
 */
export const WORKSPACE_RPC_TIMEOUT_MS = 10_000;

/**
 * Most workspace requests the server keeps waiting on one runner connection.
 * One more fails at once with `busy`.
 */
export const MAX_WORKSPACE_REQUESTS_IN_FLIGHT = 8;

/** Kinds of directory entry. `other`: a socket, FIFO or device. */
export const WORKSPACE_ENTRY_TYPES = ['file', 'directory', 'symlink', 'other'] as const;

/** Schema of a directory entry kind. */
export const WorkspaceEntryTypeSchema = z.enum(WORKSPACE_ENTRY_TYPES);

/** Kind of a directory entry, see {@link WORKSPACE_ENTRY_TYPES}. */
export type WorkspaceEntryType = z.infer<typeof WorkspaceEntryTypeSchema>;

/**
 * Git state of a workspace entry, as the files panel marks it.
 *
 * @remarks
 * For a file: `clean` (tracked, unchanged), `modified` (tracked and changed
 * in the index or the working tree, renames and type changes included),
 * `new` (untracked, or added to the index), `conflicted` (unmerged) or
 * `ignored`. For a directory: `ignored` when git ignores it, `new` when
 * nothing in it is tracked, `modified` when something below it is changed,
 * new, deleted or conflicted, else `clean`. Absent (`null` on the entry)
 * outside a git repository.
 */
export const WORKSPACE_GIT_STATES = ['clean', 'modified', 'new', 'conflicted', 'ignored'] as const;

/** Schema of an entry's git state. */
export const WorkspaceGitStateSchema = z.enum(WORKSPACE_GIT_STATES);

/** Git state of an entry, see {@link WORKSPACE_GIT_STATES}. */
export type WorkspaceGitState = z.infer<typeof WorkspaceGitStateSchema>;

/** Schema of one entry of a directory listing. */
export const WorkspaceEntrySchema = z.object({
  /** Name in its directory; the path is `joinWorkspacePath(listing.path, name)`. */
  name: WorkspaceEntryNameSchema,
  type: WorkspaceEntryTypeSchema,
  /** Size in bytes for a file, null otherwise. */
  size: z.int().min(0).nullable(),
  /** Git state, or null outside a git repository. */
  git: WorkspaceGitStateSchema.nullable(),
});

/** One entry of a directory listing. */
export type WorkspaceEntry = z.infer<typeof WorkspaceEntrySchema>;

/** Fields of a directory listing (shared by the RPC and the REST response). */
const listingShape = {
  /** The listed directory. */
  path: WorkspacePathSchema,
  /**
   * Entries, directories first, then by name in UTF-16 code unit order.
   * `.git` and names that are not valid segments are never listed.
   */
  entries: z.array(WorkspaceEntrySchema).max(MAX_WORKSPACE_LIST_ENTRIES),
  /** True when the directory has more entries than were returned. */
  truncated: z.boolean(),
};

/** Schema of `GET /api/sessions/:id/workspace/tree`: the entries of one directory. */
export const WorkspaceListingSchema = z.object(listingShape);

/** The entries of one workspace directory. */
export type WorkspaceListing = z.infer<typeof WorkspaceListingSchema>;

/**
 * How a file's bytes were classified: `text` when valid UTF-8 without a NUL
 * byte in its first 8,000 bytes (git's heuristic), else `binary`.
 */
export const WORKSPACE_FILE_KINDS = ['text', 'binary'] as const;

/** Schema of a file classification, see {@link WORKSPACE_FILE_KINDS}. */
export const WorkspaceFileKindSchema = z.enum(WORKSPACE_FILE_KINDS);

/** Fields of a file read (shared by the RPC and the REST response). */
const fileShape = {
  path: WorkspaceEntryPathSchema,
  /** Size of the whole file in bytes. */
  size: z.int().min(0),
  kind: WorkspaceFileKindSchema,
  /**
   * The text, for a text file: at most the requested bytes, cut at a
   * character boundary. Always null for a binary file.
   */
  content: z.string().nullable(),
  /** True when `content` is not the whole file; always false for a binary file. */
  truncated: z.boolean(),
  /** Git state, or null outside a git repository. */
  git: WorkspaceGitStateSchema.nullable(),
};

/**
 * Checks that a file read carries content exactly when it is text, and is
 * truncated only when it is text.
 *
 * @param file - Parsed file read.
 * @returns True when consistent.
 */
const consistentFile = (file: {
  kind: string;
  content: string | null;
  truncated: boolean;
}): boolean =>
  file.kind === 'text' ? file.content !== null : file.content === null && !file.truncated;

/** Schema of `GET /api/sessions/:id/workspace/file`: one file's preview. */
export const WorkspaceFileSchema = z
  .object(fileShape)
  .refine(consistentFile, 'A text file has content, a binary file has none');

/** A file's preview. */
export type WorkspaceFile = z.infer<typeof WorkspaceFileSchema>;

/** Fields of a git summary (shared by the RPC and the REST response). */
const gitSummaryShape = {
  /** False when the workspace is not inside a git repository; every other field is then null or 0. */
  isRepository: z.boolean(),
  /** Checked-out branch, or null (detached HEAD, no repository). */
  branch: z.string().nullable(),
  /** Commit at HEAD, or null (no commit yet, no repository). */
  headCommit: z.string().nullable(),
  /** Upstream of the branch (`origin/main`), or null when it has none. */
  upstream: z.string().nullable(),
  /** Commits on the branch not on its upstream; null without upstream. */
  ahead: z.int().min(0).nullable(),
  /** Commits on the upstream not on the branch; null without upstream. */
  behind: z.int().min(0).nullable(),
  /** Changed paths by state: the `git status` entries, ignored files excluded. */
  changes: z.object({
    modified: z.int().min(0),
    new: z.int().min(0),
    deleted: z.int().min(0),
    conflicted: z.int().min(0),
  }),
  /** Number of changed paths: the sum of `changes`. */
  changedFiles: z.int().min(0),
};

/**
 * Checks that `changedFiles` is the sum of `changes`.
 *
 * @param summary - Parsed summary.
 * @returns True when consistent.
 */
const consistentSummary = (summary: {
  changes: { modified: number; new: number; deleted: number; conflicted: number };
  changedFiles: number;
}): boolean => {
  const { modified, new: added, deleted, conflicted } = summary.changes;
  return summary.changedFiles === modified + added + deleted + conflicted;
};

/** Schema of `GET /api/sessions/:id/workspace/git`: the workspace's git state. */
export const WorkspaceGitSummarySchema = z
  .object(gitSummaryShape)
  .refine(consistentSummary, 'changedFiles must be the sum of changes');

/** The git state of a workspace. */
export type WorkspaceGitSummary = z.infer<typeof WorkspaceGitSummarySchema>;

/** Schema of the query of `GET /api/sessions/:id/workspace/tree`: `path` defaults to the root. */
export const WorkspaceTreeQuerySchema = z.object({
  path: WorkspacePathSchema.default(''),
});

/** Query of `GET /api/sessions/:id/workspace/tree`. */
export type WorkspaceTreeQuery = z.input<typeof WorkspaceTreeQuerySchema>;

/**
 * Schema of the query of `GET /api/sessions/:id/workspace/file`: the file,
 * and how many bytes to read at most (default and maximum
 * {@link MAX_WORKSPACE_READ_BYTES}).
 */
export const WorkspaceFileQuerySchema = z.object({
  path: WorkspaceEntryPathSchema,
  maxBytes: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_WORKSPACE_READ_BYTES)
    .default(MAX_WORKSPACE_READ_BYTES),
});

/** Query of `GET /api/sessions/:id/workspace/file`. */
export type WorkspaceFileQuery = z.input<typeof WorkspaceFileQuerySchema>;

/**
 * Schema of a workspace request, the `request` of a `workspace.request`
 * server message.
 *
 * @remarks
 * `list`: the entries of a directory. `read`: up to `maxBytes` of a file.
 * `git_summary`: branch, upstream distance and change counts.
 */
export const WorkspaceRequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list'), path: WorkspacePathSchema }),
  z.object({
    op: z.literal('read'),
    path: WorkspaceEntryPathSchema,
    maxBytes: z.int().min(1).max(MAX_WORKSPACE_READ_BYTES),
  }),
  z.object({ op: z.literal('git_summary') }),
]);

/** A workspace request. */
export type WorkspaceRequest = z.infer<typeof WorkspaceRequestSchema>;

/** Operation of a workspace request. */
export type WorkspaceOperation = WorkspaceRequest['op'];

/** Schema of a successful workspace response: the body of the request's `op`. */
export const WorkspaceResponseSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list'), ...listingShape }),
  z
    .object({ op: z.literal('read'), ...fileShape })
    .refine(consistentFile, 'A text file has content, a binary file has none'),
  z
    .object({ op: z.literal('git_summary'), ...gitSummaryShape })
    .refine(consistentSummary, 'changedFiles must be the sum of changes'),
]);

/** A successful workspace response. */
export type WorkspaceResponse = z.infer<typeof WorkspaceResponseSchema>;

/**
 * Error codes of the workspace RPC and its REST routes.
 *
 * @remarks
 * Answered by the runner: `invalid_request` (it cannot handle the request),
 * `not_found`, `not_a_directory` (`list` on something else), `not_a_file`
 * (`read` on something else), `outside_workspace` (a symbolic link leads out
 * of the workspace), `workspace_unavailable` (the session is not attached,
 * its workspace is not ready, or it was detached), `internal`.
 * Produced by the server: `unsupported` (the runner did not announce
 * `workspace.rpc`), `runner_unavailable` (no runner connection on this
 * server instance), `timeout` (no answer within
 * {@link WORKSPACE_RPC_TIMEOUT_MS}), `busy` (already
 * {@link MAX_WORKSPACE_REQUESTS_IN_FLIGHT} requests waiting).
 */
export const WORKSPACE_ERROR_CODES = [
  'invalid_request',
  'not_found',
  'not_a_directory',
  'not_a_file',
  'outside_workspace',
  'workspace_unavailable',
  'unsupported',
  'runner_unavailable',
  'timeout',
  'busy',
  'internal',
] as const;

/** Schema of a workspace error code. */
export const WorkspaceErrorCodeSchema = z.enum(WORKSPACE_ERROR_CODES);

/** A workspace error code, see {@link WORKSPACE_ERROR_CODES}. */
export type WorkspaceErrorCode = z.infer<typeof WorkspaceErrorCodeSchema>;

/** HTTP status of the REST answer for each workspace error code. */
export const WORKSPACE_ERROR_HTTP_STATUS: Readonly<Record<WorkspaceErrorCode, number>> = {
  invalid_request: 400,
  not_found: 404,
  not_a_directory: 409,
  not_a_file: 409,
  outside_workspace: 403,
  workspace_unavailable: 409,
  unsupported: 501,
  runner_unavailable: 503,
  timeout: 504,
  busy: 429,
  internal: 500,
};

/** Longest error message of a workspace response, in characters. */
export const MAX_WORKSPACE_ERROR_MESSAGE_LENGTH = 1000;

/** Schema of a workspace error: a code and a message for the user. */
export const WorkspaceErrorSchema = z.object({
  code: WorkspaceErrorCodeSchema,
  message: z.string().max(MAX_WORKSPACE_ERROR_MESSAGE_LENGTH),
});

/** A workspace error. */
export type WorkspaceError = z.infer<typeof WorkspaceErrorSchema>;

/** Schema of the `result` of a `workspace.response`: the response, or an error. */
export const WorkspaceRpcResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), response: WorkspaceResponseSchema }),
  z.object({ status: z.literal('error'), error: WorkspaceErrorSchema }),
]);

/** Result of a workspace request. */
export type WorkspaceRpcResult = z.infer<typeof WorkspaceRpcResultSchema>;

/**
 * Schema of the server → runner `workspace.request` message.
 *
 * @remarks
 * Sent only to a runner that announced `workspace.rpc`. Not stored and not
 * resent: a request is lost with its connection (the REST call then fails
 * with `runner_unavailable`).
 */
export const WorkspaceRequestMessageSchema = z.object({
  type: z.literal('workspace.request'),
  /** Correlation id, chosen by the server; the response echoes it. */
  requestId: IdSchema,
  /** Session whose workspace is meant. */
  sessionId: IdSchema,
  request: WorkspaceRequestSchema,
});

/** A `workspace.request` message. */
export type WorkspaceRequestMessage = z.infer<typeof WorkspaceRequestMessageSchema>;

/**
 * Schema of the runner → server `workspace.response` message.
 *
 * @remarks
 * Exactly one per request, on the connection the request arrived on. The
 * server ignores a response whose `requestId` it no longer waits for (too
 * late, or unknown), and treats one whose `op` differs from the request's
 * as `internal`.
 */
export const WorkspaceResponseMessageSchema = z.object({
  type: z.literal('workspace.response'),
  requestId: IdSchema,
  sessionId: IdSchema,
  result: WorkspaceRpcResultSchema,
});

/** A `workspace.response` message. */
export type WorkspaceResponseMessage = z.infer<typeof WorkspaceResponseMessageSchema>;
