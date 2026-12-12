import { randomUUID } from 'node:crypto';
import { basename, extname } from 'node:path';
import {
  ARTIFACT_UPLOAD_TIMEOUT_MS,
  ArtifactNameSchema,
  ArtifactRefSchema,
  ArtifactSchema,
  ArtifactUploadErrorSchema,
  isRetryableArtifactUploadError,
  MAX_ARTIFACT_UPLOAD_ATTEMPTS,
  MAX_CONCURRENT_ARTIFACT_UPLOADS,
  runnerArtifactUploadPath,
  type ArtifactRef,
  type ArtifactUploadErrorCode,
} from '@app/protocol';
import { ARTIFACT_TOOL_NAME, type ToolResponse } from '../tools/tool-protocol.js';
import { snapshotArtifact, type ArtifactSnapshot } from './snapshot.js';

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.avif': 'image/avif',
  '.csv': 'text/csv',
  '.gif': 'image/gif',
  '.gz': 'application/gzip',
  '.htm': 'text/html',
  '.html': 'text/html',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.log': 'text/plain',
  '.markdown': 'text/markdown',
  '.md': 'text/markdown',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.tar': 'application/x-tar',
  '.tsv': 'text/tab-separated-values',
  '.txt': 'text/plain',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.zip': 'application/zip',
};

const REFUSALS: Record<ArtifactUploadErrorCode, string> = {
  unauthorized: 'The server refused the runner credentials. Contact the server operator.',
  token_superseded:
    "The server no longer accepts this sandbox's runner credentials: the sandbox was stopped or replaced.",
  insufficient_scope:
    'The runner credentials do not allow artifact uploads. Contact the server operator.',
  not_found: 'The server could not find this session. Reopen the session before retrying.',
  session_closed: 'The session has ended. Save the file from an active session.',
  too_large: 'The server rejected the artifact size. Save a smaller file.',
  size_mismatch: 'The server received an incomplete file. Try again.',
  digest_mismatch: 'The server could not verify the file contents. Try again.',
  limit_reached: 'This session has 100 artifacts. Delete one before trying again.',
  internal: 'The server could not store the file. Try again later.',
};

type Attempt = { artifact: ArtifactRef } | { message: string; retry: boolean };

function failure(message: string): ToolResponse {
  return { exitCode: 1, stdout: '', stderr: `${ARTIFACT_TOOL_NAME}: ${message}\n` };
}

function snapshotFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  switch (code) {
    case 'ENOENT':
    case 'ENOTDIR':
      return 'File not found. Check the path and try again.';
    case 'EACCES':
    case 'EPERM':
      return 'Could not open the file. Check its permissions.';
    case 'ELOOP':
      return 'The path changed or contains a symlink loop. Choose a regular workspace file.';
    case 'ENOSPC':
      return 'Could not stage the file. Free sandbox disk space and try again.';
    default:
      return code === undefined && error instanceof Error
        ? error.message
        : 'Could not read the file. Check the path and try again.';
  }
}

function uploadBody(snapshot: ArtifactSnapshot): ReadableStream<Uint8Array<ArrayBuffer>> {
  let position = 0;
  return new ReadableStream({
    async pull(controller) {
      if (position === snapshot.size) {
        controller.close();
        return;
      }
      const buffer = new Uint8Array(Math.min(64 * 1024, snapshot.size - position));
      const { bytesRead } = await snapshot.file.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) throw new Error('Artifact snapshot ended early');
      position += bytesRead;
      controller.enqueue(buffer.subarray(0, bytesRead));
    },
  });
}

/** Uploads artifacts for all sessions of a runner, with one shared concurrency limit. */
export class ArtifactUploads {
  private active = 0;

  /**
   * Creates the runner-scoped uploader.
   *
   * @param serverUrl - Server base HTTP URL.
   * @param runnerToken - Bearer token used only for the HTTP request.
   * @param dataDir - Runner volume directory.
   */
  constructor(
    private readonly serverUrl: string,
    private readonly runnerToken: string,
    private readonly dataDir: string,
  ) {}

  /**
   * Saves a file, then calls the session to persist its event.
   *
   * @param sessionId - Session that owns the artifact.
   * @param workdir - Session working directory.
   * @param path - Absolute path within the working directory.
   * @param signal - Aborted when the request or session ends.
   * @param record - Persists the server-issued reference in the session event log.
   * @returns The tool's exit code and output.
   */
  async save(
    sessionId: string,
    workdir: string,
    path: string,
    signal: AbortSignal,
    record: (artifact: ArtifactRef) => Promise<boolean>,
  ): Promise<ToolResponse> {
    const name = ArtifactNameSchema.safeParse(basename(path));
    if (!name.success) {
      return failure('Use a file name of 1 to 255 characters without slashes or backslashes.');
    }
    if (path.includes('\0')) return failure('Use a workspace path without NUL characters.');
    if (this.active >= MAX_CONCURRENT_ARTIFACT_UPLOADS) {
      return failure('Two artifact uploads are already running. Wait for one to finish and retry.');
    }
    const interrupted = 'The upload was interrupted. Check Artifacts before trying again.';
    this.active += 1;
    let snapshot: ArtifactSnapshot | undefined;
    try {
      signal.throwIfAborted();
      snapshot = await snapshotArtifact(this.dataDir, workdir, path, signal);
      const route = runnerArtifactUploadPath(sessionId, {
        requestId: randomUUID(),
        name: name.data,
        mediaType: MEDIA_TYPES[extname(name.data).toLowerCase()] ?? 'application/octet-stream',
        sha256: snapshot.sha256,
      });
      const url = new URL(`${this.serverUrl}${route}`);
      let attempts = 0;
      let result: Attempt;
      do {
        signal.throwIfAborted();
        result = await this.upload(url, sessionId, snapshot, signal);
        signal.throwIfAborted();
        attempts += 1;
      } while ('retry' in result && result.retry && attempts < MAX_ARTIFACT_UPLOAD_ATTEMPTS);
      if ('message' in result) {
        return failure(
          result.retry
            ? `Upload failed after ${String(attempts)} attempts. ${result.message}`
            : result.message,
        );
      }
      if (!(await record(result.artifact))) {
        return failure(`Artifact ${result.artifact.id} was saved. Find it in Artifacts.`);
      }
      return { exitCode: 0, stdout: `${result.artifact.id}\n`, stderr: '' };
    } catch (error) {
      return failure(signal.aborted ? interrupted : snapshotFailure(error));
    } finally {
      this.active -= 1;
      await snapshot?.file.close();
    }
  }

  private async upload(
    url: URL,
    sessionId: string,
    snapshot: ArtifactSnapshot,
    signal: AbortSignal,
  ): Promise<Attempt> {
    const finish = new AbortController();
    const timeout = AbortSignal.timeout(ARTIFACT_UPLOAD_TIMEOUT_MS);
    try {
      const request: RequestInit & { duplex: 'half' } = {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.runnerToken}`,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(snapshot.size),
        },
        body: snapshot.size === 0 ? null : uploadBody(snapshot),
        duplex: 'half',
        redirect: 'manual',
        signal: AbortSignal.any([signal, timeout, finish.signal]),
      };
      const response = await fetch(url, request);
      const body: unknown = await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      if (response.status === 200 || response.status === 201) {
        const metadata = ArtifactSchema.safeParse(body);
        const artifact = ArtifactRefSchema.safeParse(body);
        if (
          !metadata.success ||
          !artifact.success ||
          metadata.data.sessionId !== sessionId ||
          artifact.data.size !== snapshot.size ||
          artifact.data.sha256 !== snapshot.sha256
        ) {
          return {
            message:
              'The server returned invalid artifact metadata. Check Artifacts and contact the server operator.',
            retry: false,
          };
        }
        return { artifact: artifact.data };
      }
      const error = ArtifactUploadErrorSchema.safeParse(body);
      if (error.success) {
        return {
          message: REFUSALS[error.data.code],
          retry: isRetryableArtifactUploadError(error.data.code),
        };
      }
      const message =
        response.status === 404
          ? 'This server does not offer artifact uploads for this session.'
          : `The server returned HTTP ${String(response.status)}. Contact the server operator.`;
      return { message, retry: false };
    } catch {
      return {
        message: timeout.aborted
          ? 'The upload timed out. Check Artifacts before trying again.'
          : 'The connection failed. Check Artifacts before trying again.',
        retry: true,
      };
    } finally {
      // A server can reject a request before consuming its whole body.
      finish.abort();
    }
  }
}
