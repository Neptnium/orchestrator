import { Inject, Injectable } from '@nestjs/common';
import {
  cutToLength,
  MAX_SANDBOX_BUILD_LOG_LENGTH,
  sandboxImageRegistry,
  type SandboxBuildLog,
} from '@app/protocol';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import type { SandboxRow } from '../db/schema.js';
import { RepositoryBuildContext } from './repository-build-context.js';
import { SANDBOX_PROVIDER, SandboxImageError, type SandboxProvider } from './sandbox-provider.js';
import { SandboxRegistryService, sandboxImageRefusal } from './sandbox-registry.service.js';

/**
 * Resolves the pre-start image of a project sandbox. Postgres holds the
 * selection and final build log, Docker holds the rebuildable image cache.
 */
@Injectable()
export class ProjectSandboxImages {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
    @Inject(SandboxRegistryService) private readonly registry: SandboxRegistryService,
    @Inject(RepositoryBuildContext) private readonly repository: RepositoryBuildContext,
  ) {}

  /**
   * Prepares the image without holding a sandbox row lock during Docker or Git calls.
   * @param sandbox - Official base and optional image selection captured at session creation.
   * @param signal - Provision attempt signal.
   * @param onBuildLog - Receives the result to persist with the current attempt's lifecycle update.
   * @returns The verified image id or the configured default.
   * @throws SandboxImageError if the server refuses or cannot prepare the image.
   */
  async prepare(
    sandbox: Pick<SandboxRow, 'id' | 'image' | 'image_source'>,
    signal: AbortSignal,
    onBuildLog: (log: SandboxBuildLog) => void,
  ): Promise<string> {
    const { id: sandboxId, image: base, image_source: source } = sandbox;
    if (source === null) return base;
    const refusal = sandboxImageRefusal(this.config.sandbox, source);
    if (refusal !== null) throw new SandboxImageError(refusal);
    const project = await this.db
      .selectFrom('sessions')
      .innerJoin('projects', 'projects.id', 'sessions.project_id')
      .select(['projects.id', 'projects.repo_url', 'projects.organization_id'])
      .where('sessions.sandbox_id', '=', sandboxId)
      .executeTakeFirst();
    if (project === undefined) throw new SandboxImageError('The sandbox project no longer exists');
    if (source.kind === 'image') {
      if (this.provider.pullImage === undefined) {
        throw new SandboxImageError('This sandbox provider cannot pull a project image');
      }
      const registry = sandboxImageRegistry(source.reference);
      let login;
      try {
        login = await this.registry.read(this.db, project.id, registry);
      } catch {
        throw new SandboxImageError(
          'Could not open the saved registry login. Save the login again in project settings.',
        );
      }
      return this.provider.pullImage(
        source.reference,
        base,
        login === null ? null : { ...login, registry },
        signal,
      );
    }

    let output = '';
    let truncated = false;
    let status: SandboxBuildLog['status'] = 'failed';
    const append = (text: string): void => {
      // Retain a tail so a long build still shows the error that ended it.
      output += text;
      if (output.length > MAX_SANDBOX_BUILD_LOG_LENGTH) {
        truncated = true;
        output = output.slice(-MAX_SANDBOX_BUILD_LOG_LENGTH);
      }
    };
    try {
      if (this.provider.buildImage === undefined) {
        throw new SandboxImageError('This sandbox provider cannot build a Dockerfile');
      }
      const context = await this.repository.read(
        project.repo_url,
        project.organization_id,
        source.branch,
        source.path,
        base,
        signal,
      );
      const result = await this.provider.buildImage(
        {
          projectId: project.id,
          context,
          dockerfile: source.path,
          resources: this.config.sandbox,
          onOutput: append,
        },
        base,
        signal,
      );
      status = result.cached ? 'cached' : 'built';
      return result.image;
    } finally {
      signal.throwIfAborted();
      const safeOutput = cutToLength(
        secrets
          .redact(output)
          .replace(/[^\P{Cc}\t\n\r]/gu, '')
          .replace(/\p{Cs}/gu, '\uFFFD'),
        MAX_SANDBOX_BUILD_LOG_LENGTH,
      );
      onBuildLog({ status, output: safeOutput, truncated });
    }
  }
}
