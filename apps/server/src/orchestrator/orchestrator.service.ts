import { Inject, Injectable } from '@nestjs/common';
import {
  DEFAULT_ORCHESTRATOR_SUGGESTIONS,
  type OrchestratorHome,
  type SessionAgentChoice,
  SESSION_ROLE_LABELS,
  type SessionSummary,
} from '@app/protocol';
import { DATABASE, type Db } from '../db/database.js';
import { toSessionSummary } from '../sessions/mappers.js';
import { type Actor, SessionsService } from '../sessions/sessions.service.js';
import { findOrchestratorSession, OrchestratorSessionExistsError } from './orchestrator-session.js';

/** Outcome of {@link OrchestratorService.ensure}. */
export interface EnsuredOrchestrator {
  /** The home, with the project's orchestrator session. */
  home: OrchestratorHome;
  /** True when this call created the session. */
  created: boolean;
}

/**
 * The orchestrator home of a project: its orchestrator session, read or
 * created, and the suggestions.
 *
 * @remarks
 * The orchestrator session is an ordinary session with the `orchestrator`
 * role, created through {@link SessionsService.create} like any other. That
 * a project has at most one that is live and not archived is decided by the
 * database (a unique index), not by a check made here.
 */
@Injectable()
export class OrchestratorService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SessionsService) private readonly sessions: SessionsService,
  ) {}

  /**
   * Reads the orchestrator home of a project. Starts nothing.
   *
   * @param actor - The signed-in user.
   * @param projectId - Project id.
   * @returns The home; `session` is null when the project has no live orchestrator session.
   * @throws NotFoundException when the project is absent or owned by someone else.
   */
  async home(actor: Actor, projectId: string): Promise<OrchestratorHome> {
    await this.sessions.requireScope(actor, projectId);
    const row = await findOrchestratorSession(this.db, actor.id, projectId);
    return this.homeOf(projectId, row === undefined ? null : toSessionSummary(row));
  }

  /**
   * Returns the project's orchestrator session, creating it when there is
   * none.
   *
   * @remarks
   * Two calls at once create one session: the second creation is refused by
   * the unique index, and that call then returns the session of the first.
   * The agent settings apply only to a session this call creates.
   *
   * @param actor - The signed-in user.
   * @param projectId - Project id.
   * @param choice - Agent fields the request explicitly chose.
   * @returns The home, and whether the session was created by this call.
   * @throws NotFoundException when the project is absent or owned by someone else.
   * @throws ConflictException when a session must be created and the driver is
   *   unavailable or the project archived.
   * @throws HttpException 429 when the active sandbox limit is reached.
   */
  async ensure(
    actor: Actor,
    projectId: string,
    choice: SessionAgentChoice,
  ): Promise<EnsuredOrchestrator> {
    await this.sessions.requireScope(actor, projectId);
    const existing = await findOrchestratorSession(this.db, actor.id, projectId);
    if (existing !== undefined) {
      return { home: this.homeOf(projectId, toSessionSummary(existing)), created: false };
    }
    try {
      const { sandbox: _sandbox, ...session } = await this.sessions.create(
        actor,
        {
          name: SESSION_ROLE_LABELS.orchestrator,
          repoUrl: null,
          projectId,
          role: 'orchestrator',
          title: null,
          parentSessionId: null,
        },
        choice,
      );
      return { home: this.homeOf(projectId, session), created: true };
    } catch (error) {
      if (!(error instanceof OrchestratorSessionExistsError)) throw error;
      // Another request created it between the read and the write.
      const winner = await findOrchestratorSession(this.db, actor.id, projectId);
      if (winner === undefined) throw error;
      return { home: this.homeOf(projectId, toSessionSummary(winner)), created: false };
    }
  }

  private homeOf(projectId: string, session: SessionSummary | null): OrchestratorHome {
    return { projectId, session, suggestions: [...DEFAULT_ORCHESTRATOR_SUGGESTIONS] };
  }
}
