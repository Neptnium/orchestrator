import { Inject, Injectable } from '@nestjs/common';
import { GitBranchNameSchema } from '@app/protocol';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';

/** Default branch of a project whose repository's `HEAD` cannot be read. */
export const FALLBACK_DEFAULT_BRANCH = 'main';

/** Longest wait for a repository's ref advertisement, in milliseconds. */
export const DEFAULT_BRANCH_LOOKUP_TIMEOUT_MS = 5_000;

/** Bytes of the ref advertisement read at most; `HEAD` comes first. */
const MAX_ADVERTISEMENT_BYTES = 64 * 1024;

/**
 * Finds the branch `HEAD` points to in a git smart-HTTP ref advertisement.
 *
 * @remarks
 * The first ref line of `GET <repo>/info/refs?service=git-upload-pack`
 * lists the server's capabilities, among them
 * `symref=HEAD:refs/heads/<branch>`. The name must be followed by a
 * separator, so a partial read never yields a truncated name.
 *
 * @param advertisement - Start of the response body.
 * @returns The branch, or null when absent or not a valid branch name.
 */
export function parseHeadSymref(advertisement: string): string | null {
  const match = /symref=HEAD:refs\/heads\/([^\s\0]+)[\s\0]/.exec(advertisement);
  const branch = match?.[1];
  if (branch === undefined) return null;
  return GitBranchNameSchema.safeParse(branch).success ? branch : null;
}

/**
 * Reads the default branch of a public repository over git's smart HTTP
 * protocol.
 *
 * @remarks
 * One GET to `<repo>/info/refs?service=git-upload-pack`, without
 * credentials, without following redirects, bounded in time and size. The
 * URL has already passed `RepoUrlSchema` (public `https`, a domain name, no
 * credentials).
 *
 * @param repoUrl - Repository URL.
 * @param options - `fetch` implementation (tests) and timeout.
 * @returns The branch, or null when the repository does not say.
 * @throws Error when the request fails or times out.
 */
export async function readDefaultBranch(
  repoUrl: string,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<string | null> {
  const url = new URL(repoUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/info/refs`;
  url.search = 'service=git-upload-pack';
  url.hash = '';
  const response = await (options.fetch ?? fetch)(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_BRANCH_LOOKUP_TIMEOUT_MS),
  });
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    return null;
  }
  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return parseHeadSymref(text);
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
      const branch = parseHeadSymref(text);
      if (branch !== null || bytes >= MAX_ADVERTISEMENT_BYTES) return branch;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * Picks the default branch of a new project when the request does not give
 * one.
 *
 * @remarks
 * Reads the repository's `HEAD` ({@link readDefaultBranch}) unless
 * `ORCH_REPO_HEAD_LOOKUP` is off, and falls back to
 * {@link FALLBACK_DEFAULT_BRANCH}: a project is created even when the
 * repository cannot be reached.
 */
@Injectable()
export class DefaultBranchResolver {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('projects');
  }

  /**
   * Returns the default branch of a repository.
   *
   * @param repoUrl - Repository URL (validated).
   * @returns Its `HEAD` branch, or {@link FALLBACK_DEFAULT_BRANCH}.
   */
  async resolve(repoUrl: string): Promise<string> {
    if (!this.config.projects.repoHeadLookup) return FALLBACK_DEFAULT_BRANCH;
    try {
      const branch = await readDefaultBranch(repoUrl);
      if (branch !== null) return branch;
      this.logger.info('repository did not name its default branch; using the fallback', {
        repoUrl,
      });
    } catch (error) {
      this.logger.warn('reading the repository default branch failed; using the fallback', {
        repoUrl,
        error: String(error),
      });
    }
    return FALLBACK_DEFAULT_BRANCH;
  }
}
