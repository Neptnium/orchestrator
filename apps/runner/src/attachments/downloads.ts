import { createHash, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ATTACHMENT_DOWNLOAD_HTTP_STATUS,
  ATTACHMENT_DOWNLOAD_TIMEOUT_MS,
  checkAttachmentDownload,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS,
  MAX_CONCURRENT_ATTACHMENT_DOWNLOADS,
  MAX_PROMPT_ATTACHMENT_BYTES,
  MAX_STAGED_ATTACHMENT_BYTES,
  runnerAttachmentPath,
  type AttachmentRef,
} from '@app/protocol';
import type { DriverAttachment } from '../drivers/agent-driver.js';

const INITIAL_RETRY_DELAY_MS = 1_000;
// Verified files of a session, shared by its prompts, in its session directory.
const STAGING_DIR = 'attachments';
// A file being written: renamed to its final name only once complete.
const PARTIAL_PREFIX = '.partial-';
// Per-prompt directories of runners before files were shared within a session.
const LEGACY_DIR_PREFIX = 'attachments-';
// Claude Code uses extensions when opening linked images and PDFs. Only fixed
// suffixes are used here, keeping the original name out of the local path.
const ATTACHMENT_EXTENSIONS = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp'],
  ['application/pdf', '.pdf'],
]);

/** A required prompt attachment could not be downloaded, checked or stored. */
export class AttachmentUnavailableError extends Error {
  constructor(name: string) {
    super(`Could not prepare attachment ${JSON.stringify(name)}`);
  }
}

/** Options of {@link AttachmentDownloads}. */
export interface AttachmentDownloadsOptions {
  /** Bound of each session's staged bytes; {@link MAX_STAGED_ATTACHMENT_BYTES} by default. */
  maxStagedBytes?: number;
}

/**
 * Removes what an earlier runner process left in a session directory: files
 * a crash interrupted while they were written, and the per-prompt
 * `attachments-*` directories of earlier runners (possibly partial).
 *
 * @remarks
 * Call at runner start, before the session runs a turn: no download is
 * running then, and the drivers start new conversations, so nothing refers
 * to those files. Complete files in the staging directory stay for reuse:
 * each is checked against its reference before it is used again.
 *
 * @param sessionDir - Directory of the session buffer.
 * @throws Error when an entry cannot be listed or removed (a missing
 *   directory is not an error).
 */
export async function removeStaleAttachments(sessionDir: string): Promise<void> {
  for (const name of await entries(sessionDir)) {
    if (name.startsWith(LEGACY_DIR_PREFIX))
      await rm(join(sessionDir, name), { recursive: true, force: true });
  }
  const dir = join(sessionDir, STAGING_DIR);
  for (const name of await entries(dir)) {
    if (name.startsWith(PARTIAL_PREFIX))
      await rm(join(dir, name), { recursive: true, force: true });
  }
}

/** Downloads prompt attachments, sharing one concurrency limit across runner sessions. */
export class AttachmentDownloads {
  private active = 0;
  private readonly waiting = new Set<() => void>();
  private readonly maxStagedBytes: number;

  constructor(
    private readonly serverUrl: string,
    private readonly runnerToken: string,
    options: AttachmentDownloadsOptions = {},
  ) {
    this.maxStagedBytes = options.maxStagedBytes ?? MAX_STAGED_ATTACHMENT_BYTES;
  }

  /**
   * Makes the verified files of a prompt available under the runner's
   * session directory, in prompt order.
   *
   * @remarks
   * A file already staged for the same attachment in this session is reused
   * when its size and digest still match the reference; any other is
   * downloaded to a temporary name and renamed once verified, so a crash
   * never leaves a partial file under a final name. The least recently used
   * files the prompt does not name are deleted first, to keep the session
   * within its staged-bytes bound. Prompts of one session are prepared one
   * at a time (one turn runs at a time). The original file names are
   * display metadata and never used as paths.
   *
   * @param sessionId - Session that received the prompt.
   * @param sessionDir - Directory of the session buffer, outside the agent workspace.
   * @param refs - References from the prompt command.
   * @param signal - Aborted when the turn or session is cancelled.
   * @returns References with their absolute local paths.
   * @throws AttachmentUnavailableError when a file cannot be prepared.
   */
  async prepare(
    sessionId: string,
    sessionDir: string,
    refs: readonly AttachmentRef[],
    signal: AbortSignal,
  ): Promise<DriverAttachment[]> {
    signal.throwIfAborted();
    const first = refs[0];
    if (first === undefined) return [];
    let total = 0;
    for (const ref of refs) {
      total += ref.size;
      if (
        ref.size > MAX_ATTACHMENT_BYTES ||
        total > MAX_PROMPT_ATTACHMENT_BYTES ||
        ref.sha256 === undefined
      )
        throw new AttachmentUnavailableError(ref.name);
    }

    const dir = join(sessionDir, STAGING_DIR);
    const files = refs.map((ref) => ({
      ref,
      path: join(dir, `${ref.id}${ATTACHMENT_EXTENSIONS.get(ref.mediaType) ?? ''}`),
    }));
    const missing: typeof files = [];
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      for (const file of files) {
        if (!(await reuseVerified(file.path, file.ref, signal))) missing.push(file);
      }
      const incoming = missing.reduce((sum, { ref }) => sum + ref.size, 0);
      await this.makeRoom(dir, new Set(files.map(({ path }) => path)), incoming);
    } catch {
      signal.throwIfAborted();
      throw new AttachmentUnavailableError(first.name);
    }

    const batch = new AbortController();
    const batchSignal = AbortSignal.any([signal, batch.signal]);
    const pending = missing.map(async ({ ref, path }) => {
      try {
        await this.acquire(batchSignal);
        try {
          batchSignal.throwIfAborted();
          const bytes = await this.download(sessionId, ref, batchSignal);
          if (bytes === null) throw new AttachmentUnavailableError(ref.name);
          await writeComplete(dir, path, bytes, batchSignal);
        } finally {
          this.release();
        }
      } catch {
        batch.abort(new AttachmentUnavailableError(ref.name));
        throw batch.signal.reason;
      }
    });
    try {
      await Promise.all(pending);
    } catch (error) {
      // Files this batch completed stay: they are verified, and a retry reuses them.
      await Promise.allSettled(pending);
      signal.throwIfAborted();
      throw error;
    }
    signal.throwIfAborted();
    return files.map(({ ref, path }) => ({ ...ref, path }));
  }

  /**
   * Deletes the least recently used staged files that the prompt does not
   * name until the session's files and the incoming bytes fit the bound.
   * @param dir - The session's staging directory.
   * @param keep - Paths of the prompt's files.
   * @param incoming - Bytes about to be downloaded.
   */
  private async makeRoom(dir: string, keep: ReadonlySet<string>, incoming: number): Promise<void> {
    const evictable: { path: string; size: number; used: number }[] = [];
    let total = incoming;
    for (const name of await readdir(dir)) {
      if (name.startsWith(PARTIAL_PREFIX)) continue;
      const path = join(dir, name);
      const info = await lstat(path).catch(() => null);
      if (info === null) continue;
      total += info.size;
      if (!keep.has(path)) evictable.push({ path, size: info.size, used: info.mtimeMs });
    }
    evictable.sort((a, b) => a.used - b.used);
    for (const file of evictable) {
      if (total <= this.maxStagedBytes) return;
      await rm(file.path, { recursive: true, force: true });
      total -= file.size;
    }
  }

  private async acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.active < MAX_CONCURRENT_ATTACHMENT_DOWNLOADS) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const wake = (): void => {
        listener[Symbol.dispose]();
        resolve();
      };
      this.waiting.add(wake);
      const listener = addAbortListener(signal, () => {
        if (this.waiting.delete(wake)) reject(new Error('Attachment download cancelled'));
      });
    });
  }

  private release(): void {
    const next = this.waiting.values().next().value;
    if (next === undefined) this.active -= 1;
    else {
      this.waiting.delete(next);
      next();
    }
  }

  private async download(
    sessionId: string,
    ref: AttachmentRef,
    signal: AbortSignal,
  ): Promise<Buffer | null> {
    const url = `${this.serverUrl}${runnerAttachmentPath(sessionId, ref.id)}`;
    for (let attempt = 0; attempt < MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS; attempt++) {
      if (attempt > 0)
        await delay(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1), undefined, { signal });
      signal.throwIfAborted();
      try {
        const response = await fetch(url, {
          headers: { authorization: `Bearer ${this.runnerToken}`, 'accept-encoding': 'identity' },
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(ATTACHMENT_DOWNLOAD_TIMEOUT_MS)]),
        });
        if (response.status !== 200) {
          // A truncated error body does not change the HTTP retry policy.
          await response.body?.cancel().catch(() => undefined);
          if (response.status !== ATTACHMENT_DOWNLOAD_HTTP_STATUS.internal) return null;
          continue;
        }
        const bytes = await readVerified(response, ref);
        if (bytes !== null) return bytes;
      } catch {
        signal.throwIfAborted();
        // Transport errors and timeouts are retried without logging the response.
      }
    }
    return null;
  }
}

async function readVerified(response: Response, ref: AttachmentRef): Promise<Buffer | null> {
  if (response.body === null) return null;
  const length = response.headers.get('content-length');
  const encoding = response.headers.get('content-encoding');
  if (
    (length !== null && length !== String(ref.size)) ||
    (encoding !== null && encoding !== 'identity')
  ) {
    await response.body.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const bytes = Buffer.allocUnsafe(ref.size);
  const hash = createHash('sha256');
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      const value: unknown = result.value;
      if (!(value instanceof Uint8Array) || value.length > ref.size - size) return null;
      hash.update(value);
      bytes.set(value, size);
      size += value.length;
    }
    return checkAttachmentDownload(ref, { size, sha256: hash.digest('hex') }) === 'ok'
      ? bytes
      : null;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * Tells whether a staged file still holds a reference's bytes, and marks it
 * as just used. Anything else at its path (an agent may edit a linked file,
 * or make it unreadable) is deleted, to be downloaded again.
 * @param path - Staged path of the attachment.
 * @param ref - Its reference.
 * @param signal - Aborts the check.
 * @returns True when the file can be used as it is.
 */
async function reuseVerified(
  path: string,
  ref: AttachmentRef,
  signal: AbortSignal,
): Promise<boolean> {
  const info = await lstat(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (info === null) return false;
  if (info.isFile() && info.size === ref.size) {
    try {
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of createReadStream(path, { signal })) {
        const bytes = chunk as Buffer;
        hash.update(bytes);
        size += bytes.length;
      }
      if (checkAttachmentDownload(ref, { size, sha256: hash.digest('hex') }) === 'ok') {
        const now = new Date();
        await utimes(path, now, now);
        return true;
      }
    } catch {
      // A file it cannot read or touch (an agent may have changed its mode) is a miss.
      signal.throwIfAborted();
    }
  }
  await rm(path, { recursive: true, force: true });
  return false;
}

/**
 * Writes verified bytes under a temporary name, then renames them to their
 * final path, so the final name only ever holds a complete file.
 * @param dir - Staging directory (the temporary file's directory).
 * @param path - Final path.
 * @param bytes - Verified bytes.
 * @param signal - Aborts the write.
 */
async function writeComplete(
  dir: string,
  path: string,
  bytes: Buffer,
  signal: AbortSignal,
): Promise<void> {
  const partial = join(dir, `${PARTIAL_PREFIX}${randomUUID()}`);
  try {
    await writeFile(partial, bytes, { flag: 'wx', mode: 0o600, signal });
    await rename(partial, path);
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Lists a directory.
 * @param dir - The directory.
 * @returns Its entry names; none when it does not exist.
 */
async function entries(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
