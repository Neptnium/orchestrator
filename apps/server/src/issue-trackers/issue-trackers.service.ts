import { projectMembership } from '../organizations/resource-membership.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  type IssueSearchResult,
  type IssueTrackerSettings,
  IssueTrackerSettingsSchema,
  MAX_PROMPT_LENGTH,
  MAX_SESSION_TITLE_LENGTH,
  type PutIssueTrackerRequestSchema,
} from '@app/protocol';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { z } from 'zod';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { openFor, sealFor, SealedValueError } from '../environment/environment-cipher.js';
import { GitHostError } from '../git-host/git-host-provider.js';
import { CommandsService } from '../sessions/commands.service.js';
import type {
  Actor,
  SessionCreationHooks,
  SessionCreationRequest,
} from '../sessions/sessions.service.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import {
  type IssueTrackerProvider,
  type TrackerIssue,
  TrackerRequestError,
} from './issue-tracker-provider.js';
import type { ProjectIssueTrackerRow } from './issue-tracker-tables.js';
import { jiraIssues } from './jira-issues.js';
import { linearIssues } from './linear-issues.js';

const TIMEOUT_MS = 8_000;
const TrackerCredentials = z.object({ token: z.string(), email: z.string().optional() });

function publicTracker(row: ProjectIssueTrackerRow): NonNullable<IssueTrackerSettings['tracker']> {
  const { tracker } = IssueTrackerSettingsSchema.parse({
    encryptionAvailable: true,
    tracker: { ...row.scope, provider: row.provider, id: row.id },
  });
  if (tracker === null) throw new Error('Tracker row has no scope');
  return tracker;
}

/**
 * Maps a failed tracker read to an answer without provider response text.
 *
 * @param error - What the read threw.
 * @returns The exception to throw: 503 when the credentials cannot be
 *   opened, 502 when the tracker refuses or fails.
 */
export function readProblem(error: unknown): HttpException {
  if (error instanceof HttpException) return error;
  if (error instanceof SealedValueError) {
    return new ServiceUnavailableException('The server cannot open the tracker credentials');
  }
  if (
    (error instanceof TrackerRequestError && [401, 403].includes(error.status ?? 0)) ||
    (error instanceof GitHostError && ['unauthorized', 'forbidden'].includes(error.kind))
  ) {
    return new BadGatewayException(
      'The issue tracker refused access. Check its credentials and permissions.',
    );
  }
  return new BadGatewayException('Could not read the issue tracker. Try again.');
}

function promptFor(issue: TrackerIssue): string {
  const header = `Work on ${issue.key} — ${issue.title}\n${issue.url}\n\n`;
  const available = MAX_PROMPT_LENGTH - header.length;
  const body =
    issue.body.length > available ? `${issue.body.slice(0, available - 1)}…` : issue.body;
  return `${header}${body}`.trimEnd();
}

/** Project-owned issue tracker links and issue-backed session creation. */
@Injectable()
export class IssueTrackersService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SourceControlRegistry) private readonly sourceControl: SourceControlRegistry,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('issue-trackers');
  }

  private project(actor: Actor, projectId: string, db = this.db) {
    return db
      .selectFrom('projects')
      .select(['id', 'repo_url', 'organization_id'])
      .where('id', '=', projectId)
      .where(projectMembership(actor.id));
  }

  private async link(actor: Actor, projectId: string) {
    const project = await this.project(actor, projectId).executeTakeFirst();
    if (project === undefined) throw new NotFoundException('Project not found');
    const tracker = await this.db
      .selectFrom('project_issue_trackers')
      .selectAll()
      .where('project_id', '=', projectId)
      .executeTakeFirst();
    return { project, tracker };
  }

  /**
   * Reads a project's public tracker settings.
   *
   * @param actor - Project owner.
   * @param projectId - Project id.
   * @returns Settings without any credentials.
   */
  async settings(actor: Actor, projectId: string): Promise<IssueTrackerSettings> {
    const { tracker } = await this.link(actor, projectId);
    return {
      encryptionAvailable: this.config.environmentKeys.current !== null,
      tracker: tracker === undefined ? null : publicTracker(tracker),
    };
  }

  /**
   * Links a tracker or replaces credentials while preserving the same scope's issue associations.
   *
   * @param actor - Project owner.
   * @param projectId - Project id.
   * @param request - Tracker scope and credentials.
   * @returns Updated public settings.
   */
  async put(
    actor: Actor,
    projectId: string,
    request: z.output<typeof PutIssueTrackerRequestSchema>,
  ): Promise<IssueTrackerSettings> {
    const project = await this.project(actor, projectId).executeTakeFirst();
    if (project === undefined) throw new NotFoundException('Project not found');
    const key = this.config.environmentKeys.current;
    const { provider } = request;
    if (provider === 'github') {
      if (
        !(
          await this.sourceControl.forRepository(
            project.repo_url,
            project.organization_id,
            'github',
          )
        ).some((serving) => serving.provider.issueTracker !== undefined)
      ) {
        throw new ConflictException(
          'Connect a GitHub App that serves the project repository first',
        );
      }
    } else {
      secrets.add(request.token);
      if (key === null)
        throw new ServiceUnavailableException(
          'Set ORCH_ENVIRONMENT_KEY to store tracker credentials',
        );
    }
    const scope =
      provider === 'github'
        ? {}
        : provider === 'jira'
          ? { site: request.site, projectKey: request.projectKey, cloudId: request.cloudId }
          : { teamId: request.teamId.toLowerCase() };

    await this.db.transaction().execute(async (tx) => {
      const project = await this.project(actor, projectId, tx).forUpdate().executeTakeFirst();
      if (project === undefined) throw new NotFoundException('Project not found');
      const previous = await tx
        .selectFrom('project_issue_trackers')
        .selectAll()
        .where('project_id', '=', projectId)
        .executeTakeFirst();
      const previousTracker = previous === undefined ? null : publicTracker(previous);
      // The Jira Cloud ID selects the endpoint for the credential. The site
      // and project key identify the tickets and their existing comments.
      const sameScope =
        previous?.provider === provider &&
        (provider === 'jira' && previousTracker?.provider === 'jira'
          ? previousTracker.site === request.site &&
            previousTracker.projectKey === request.projectKey
          : isDeepStrictEqual(previous.scope, scope));
      const id = sameScope ? previous.id : randomUUID();
      const envelope =
        provider === 'github' || key === null
          ? null
          : sealFor(
              'issue_tracker',
              key,
              id,
              JSON.stringify({
                token: request.token,
                ...(provider === 'jira' ? { email: request.email } : {}),
              }),
            );
      const settings = {
        scope: JSON.stringify(scope),
        sealed: envelope?.sealed ?? null,
        key_id: envelope?.keyId ?? null,
      };
      if (sameScope) {
        await tx.updateTable('project_issue_trackers').set(settings).where('id', '=', id).execute();
      } else {
        await tx.deleteFrom('project_issue_trackers').where('project_id', '=', projectId).execute();
        await tx
          .insertInto('project_issue_trackers')
          .values({
            id,
            project_id: projectId,
            provider,
            ...settings,
          })
          .execute();
      }
    });
    return this.settings(actor, projectId);
  }

  /**
   * Disconnects the tracker and retires its session comment deliveries.
   *
   * @param actor - Project owner.
   * @param projectId - Project id.
   */
  async remove(actor: Actor, projectId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const project = await this.project(actor, projectId, tx).forUpdate().executeTakeFirst();
      if (project === undefined) throw new NotFoundException('Project not found');
      await tx.deleteFrom('project_issue_trackers').where('project_id', '=', projectId).execute();
    });
  }

  /**
   * Lists or searches the live tracker attached to a project.
   *
   * @param actor - Project owner.
   * @param projectId - Project id.
   * @param query - Search text, or empty for recent issues.
   * @returns Scoped issue summaries and their tracker id.
   */
  async search(actor: Actor, projectId: string, query: string): Promise<IssueSearchResult> {
    const { project, tracker } = await this.link(actor, projectId);
    if (tracker === undefined) throw new NotFoundException('No issue tracker linked');
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const issues = await this.use(tracker, project, (client) => client.search(query, signal)).catch(
      (error: unknown) => {
        throw readProblem(error);
      },
    );
    return {
      trackerId: tracker.id,
      issues: issues.map((issue) => ({
        ...issue,
        key: secrets.redact(issue.key),
        url: secrets.redact(issue.url),
        title: secrets.redact(issue.title),
        status: issue.status === null ? null : secrets.redact(issue.status),
      })),
    };
  }

  /**
   * Resolves the latest issue and supplies hooks to link it and enqueue its first prompt atomically.
   *
   * @param actor - Project owner.
   * @param request - Creation request with an issue selection.
   * @returns Resolved session creation fields and its transaction hooks.
   */
  async prepareSession(
    actor: Actor,
    request: SessionCreationRequest,
  ): Promise<{
    request: SessionCreationRequest;
    hooks: SessionCreationHooks;
  }> {
    if (request.projectId === null || request.role !== 'worker' || request.issue === undefined) {
      throw new BadRequestException('Starting from an issue requires a project worker session');
    }
    const { project, tracker } = await this.link(actor, request.projectId);
    const selection = request.issue;
    if (tracker?.id !== selection.trackerId) {
      throw new ConflictException('The project issue tracker changed. Select the issue again.');
    }
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const issue = await this.use(tracker, project, (client) =>
      client.get(selection.issueId, signal),
    ).catch((error: unknown) => {
      throw readProblem(error);
    });
    if (issue === null) throw new NotFoundException('Issue not found in the linked tracker');
    return {
      request: {
        ...request,
        title: request.title ?? secrets.redact(issue.title).slice(0, MAX_SESSION_TITLE_LENGTH),
      },
      hooks: {
        after: async (tx, { sandboxId, sessionId }) => {
          const linked = await tx
            .selectFrom('project_issue_trackers')
            .select('id')
            .where('project_id', '=', project.id)
            .where('id', '=', tracker.id)
            .forKeyShare()
            .executeTakeFirst();
          if (linked === undefined)
            throw new ConflictException(
              'The project issue tracker changed. Select the issue again.',
            );
          await tx
            .insertInto('session_issues')
            .values({
              session_id: sessionId,
              tracker_id: tracker.id,
              issue_id: issue.id,
              comment_id: null,
              delivered_status: null,
            })
            .execute();
          await this.commands.enqueue(tx, sandboxId, {
            kind: 'session.prompt',
            sessionId,
            text: promptFor({
              ...issue,
              title: secrets.redact(issue.title),
              key: secrets.redact(issue.key),
              url: secrets.redact(issue.url),
              body: secrets.redact(issue.body),
            }),
          });
        },
      },
    };
  }

  /**
   * Resolves provider credentials and calls an operation in the linked scope.
   *
   * @param row - Project tracker record.
   * @param project - Project repository and organization, used by GitHub.
   * @param operation - Operation to run with the provider.
   * @returns The provider's answer.
   */
  async use<T>(
    row: ProjectIssueTrackerRow,
    project: { repo_url: string; organization_id: string },
    operation: (client: IssueTrackerProvider) => Promise<T>,
  ): Promise<T> {
    const tracker = publicTracker(row);
    if (tracker.provider === 'github') {
      return this.sourceControl.useRepository(
        project.repo_url,
        project.organization_id,
        ({ provider, canonical }) => {
          if (provider.issueTracker === undefined)
            throw new ConflictException('Connect a GitHub App first');
          return operation(provider.issueTracker(canonical));
        },
        undefined,
        'github',
      );
    }
    const credentials = this.openCredentials(row);
    if (tracker.provider === 'linear')
      return operation(linearIssues({ ...tracker, token: credentials.token }));
    if (credentials.email === undefined) throw new Error('Jira credentials have no account email');
    return operation(
      jiraIssues({ ...tracker, email: credentials.email, token: credentials.token }),
    );
  }

  /**
   * Registers tracker credentials for redaction and rotates envelopes with the previous keys.
   */
  async start(): Promise<void> {
    const rows = await this.db
      .selectFrom('project_issue_trackers')
      .selectAll()
      .where('sealed', 'is not', null)
      .execute();
    const key = this.config.environmentKeys.current;
    let unavailable = 0;
    for (const row of rows) {
      try {
        const credentials = this.openCredentials(row);
        if (key === null || key.id === row.key_id) continue;
        const envelope = sealFor('issue_tracker', key, row.id, JSON.stringify(credentials));
        await this.db
          .updateTable('project_issue_trackers')
          .set({ sealed: envelope.sealed, key_id: envelope.keyId })
          .where('id', '=', row.id)
          .where('sealed', '=', row.sealed)
          .execute();
      } catch (error) {
        if (!(error instanceof SealedValueError)) throw error;
        unavailable++;
      }
    }
    if (unavailable > 0)
      this.logger.warn('tracker credentials could not be opened', { count: unavailable });
  }

  private openCredentials(row: ProjectIssueTrackerRow): z.infer<typeof TrackerCredentials> {
    if (row.sealed === null || row.key_id === null) throw new SealedValueError('unknown_key');
    const opened = openFor('issue_tracker', this.config.environmentKeys, row.id, {
      sealed: row.sealed,
      keyId: row.key_id,
    });
    const credentials = TrackerCredentials.parse(JSON.parse(opened));
    secrets.add(credentials.token);
    return credentials;
  }
}
