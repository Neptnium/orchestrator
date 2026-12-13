import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { GitHostError } from '../git-host/git-host-provider.js';
import { isPublicAddress } from '../projects/default-branch.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import { SandboxImageError } from './sandbox-provider.js';

const exec = promisify(execFile);
const MAX_CONTEXT_BYTES = 64 * 1024 ** 2;
const MAX_DOCKERFILE_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 60_000;
// Match the classic builder's default escape and horizontal whitespace rules.
const CONTINUATION = /(^|[^\\])\\[ \t]*$/;

/**
 * Validates the Dockerfile instructions before admitting a build. The classic
 * builder supports local COPY and RUN with the normal sandbox build network.
 * Only the installed official base can resolve to an image.
 *
 * @param file - The exact Dockerfile from the uploaded archive.
 * @param base - Configured local official base image.
 * @throws SandboxImageError for instructions that could use a different image source.
 */
export function validateSandboxDockerfile(file: string, base: string): void {
  const instructions: string[] = [];
  let continued = '';
  for (const raw of file.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.replace(/^[ \t]+/, '');
    if (/^#\s*(escape|syntax|check)\s*=/i.test(line) || line.includes('\0')) {
      throw new SandboxImageError('Sandbox Dockerfiles cannot use parser directives');
    }
    if (line === '' || line.startsWith('#')) continue;
    if (CONTINUATION.test(line)) {
      continued += line.replace(CONTINUATION, '$1');
    } else {
      instructions.push(continued + line);
      continued = '';
    }
  }
  const first = instructions.shift();
  if (
    continued ||
    first === undefined ||
    /^FROM[ \t]+([^ \t]+)[ \t]*$/i.exec(first)?.[1] !== base
  ) {
    throw new SandboxImageError(`The Dockerfile must start with FROM ${base}`);
  }
  for (const instruction of instructions) {
    const [, name, args] =
      /^(RUN|COPY|USER|WORKDIR|ENV|ARG|LABEL)[ \t]+(\S.*)$/i.exec(instruction) ?? [];
    if (name === undefined || (name.toUpperCase() === 'COPY' && args?.startsWith('--') === true)) {
      throw new SandboxImageError(
        'Use a single sandbox build stage with RUN, local COPY, USER, WORKDIR, ENV, ARG and LABEL',
      );
    }
  }
}

/** Reads the committed build context without checking out or executing repository files. */
@Injectable()
export class RepositoryBuildContext {
  constructor(
    @Inject(SourceControlRegistry) private readonly sourceControl: SourceControlRegistry,
  ) {}

  /**
   * Fetches one branch and validates the exact Dockerfile in its Git archive.
   * Private repositories use the existing source control connection.
   *
   * @param repoUrl - Project repository HTTPS URL.
   * @param organizationId - Organization whose grant permits credential use.
   * @param branch - Project's default branch.
   * @param dockerfile - Repository-relative Dockerfile path.
   * @param base - Required official base image.
   * @param attempt - Provision job cancellation signal.
   * @returns The bounded tar build context.
   */
  async read(
    repoUrl: string,
    organizationId: string,
    branch: string,
    dockerfile: string,
    base: string,
    attempt: AbortSignal,
  ): Promise<Buffer> {
    const directory = await mkdtemp(join(tmpdir(), 'orch-image-'));
    const signal = AbortSignal.any([attempt, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
    try {
      const url = new URL(repoUrl);
      url.pathname = url.pathname.replace(/\/+$/, '');
      const addresses = await lookup(url.hostname, { all: true });
      const address = addresses.find(({ address }) => isPublicAddress(address));
      if (address === undefined)
        throw new SandboxImageError('The repository must resolve to a public HTTPS address');
      const ip = address.family === 6 ? `[${address.address}]` : address.address;
      const gitOptions = [
        ['http.curloptResolve', `${url.hostname}:${url.port || '443'}:${ip}`],
        ['http.followRedirects', 'false'],
        ['protocol.allow', 'never'],
        ['protocol.https.allow', 'always'],
      ] as const;
      const git = (args: string[], maxBuffer: number, header?: string) => {
        const pairs =
          header === undefined ? gitOptions : [...gitOptions, ['http.extraHeader', header]];
        const env: NodeJS.ProcessEnv = {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_COUNT: String(pairs.length),
        };
        for (const [index, [key, value]] of pairs.entries()) {
          env[`GIT_CONFIG_KEY_${index}`] = key;
          env[`GIT_CONFIG_VALUE_${index}`] = value;
        }
        return exec('git', args, { cwd: directory, env, signal, encoding: 'buffer', maxBuffer });
      };
      await git(['init', '--bare', '--template='], MAX_DOCKERFILE_BYTES);
      const fetchUrl = (remote: URL, header?: string) =>
        git(
          ['fetch', '--depth=1', '--no-tags', '--', remote.href, `refs/heads/${branch}`],
          MAX_DOCKERFILE_BYTES,
          header,
        );
      const fetch = (header?: string) =>
        fetchUrl(url, header).catch((error: unknown) => {
          signal.throwIfAborted();
          if (url.pathname.endsWith('.git')) throw error;
          // GitLab's browser URL redirects to the Git endpoint. Try that path on
          // the pinned host while keeping redirects disabled for both requests.
          const cloneUrl = new URL(url);
          cloneUrl.pathname += '.git';
          return fetchUrl(cloneUrl, header);
        });
      try {
        await fetch();
      } catch {
        signal.throwIfAborted();
        await this.sourceControl.useRepository(
          repoUrl,
          organizationId,
          async ({ provider, canonical, assertCovered }) => {
            if (provider.credentials === null) {
              throw new GitHostError(
                'not_configured',
                'The source control connection cannot fetch this repository',
              );
            }
            const login = await provider.credentials.issueRepositoryCredential({
              repository: canonical,
              authorizeRepository: assertCovered,
              permissions: { contents: 'read' },
              signal,
            });
            const auth = Buffer.from(`${login.username}:${login.token}`).toString('base64');
            await fetch(`Authorization: Basic ${auth}`);
          },
          signal,
        );
      }

      const { stdout: context } = await git(
        ['archive', '--format=tar', 'FETCH_HEAD'],
        MAX_CONTEXT_BYTES,
      );
      // git archive applies export attributes. Validate what Docker receives,
      // never a potentially different blob from the repository's tree.
      try {
        const result = exec('tar', ['-xOf', '-', '--', dockerfile], {
          cwd: directory,
          signal,
          encoding: 'utf8',
          maxBuffer: MAX_DOCKERFILE_BYTES,
        });
        result.child.stdin?.on('error', () => undefined);
        result.child.stdin?.end(context);
        validateSandboxDockerfile((await result).stdout, base);
      } catch (error) {
        if (error instanceof SandboxImageError) throw error;
        throw new SandboxImageError(
          'The Dockerfile is missing from the build context or exceeds 64 KiB',
        );
      }
      return context;
    } catch (error) {
      if (error instanceof SandboxImageError) throw error;
      throw new SandboxImageError(
        'Could not fetch the project default branch or archive its build context (limit 64 MiB)',
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
