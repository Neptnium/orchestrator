import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  runnerAttachmentPath,
  type AttachmentRef,
} from '@app/protocol';
import type { DriverAttachment } from '../drivers/agent-driver.js';

const INITIAL_RETRY_DELAY_MS = 1_000;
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

/** Downloads prompt attachments, sharing one concurrency limit across runner sessions. */
export class AttachmentDownloads {
  private active = 0;
  private readonly waiting = new Set<() => void>();

  constructor(
    private readonly serverUrl: string,
    private readonly runnerToken: string,
  ) {}

  /**
   * Saves the verified files under the runner's session directory in prompt order.
   * The original file names are display metadata and never used as paths.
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

    const dir = await mkdtemp(join(sessionDir, 'attachments-')).catch(() => {
      throw new AttachmentUnavailableError(first.name);
    });
    const batch = new AbortController();
    const batchSignal = AbortSignal.any([signal, batch.signal]);
    const pending = refs.map(async (ref, index) => {
      try {
        const extension = ATTACHMENT_EXTENSIONS.get(ref.mediaType) ?? '';
        const path = join(dir, `${index}-${ref.id}${extension}`);
        await this.acquire(batchSignal);
        try {
          batchSignal.throwIfAborted();
          const bytes = await this.download(sessionId, ref, batchSignal);
          if (bytes === null) throw new AttachmentUnavailableError(ref.name);
          await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal: batchSignal });
          return { ...ref, path };
        } finally {
          this.release();
        }
      } catch {
        batch.abort(new AttachmentUnavailableError(ref.name));
        throw batch.signal.reason;
      }
    });
    try {
      const attachments = await Promise.all(pending);
      signal.throwIfAborted();
      return attachments;
    } catch (error) {
      await Promise.allSettled(pending);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      signal.throwIfAborted();
      throw error;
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
