import { ConflictException, Inject, Injectable } from '@nestjs/common';
import {
  DEFAULT_ORCHESTRATOR_SUGGESTIONS,
  SESSION_ROLE_LABELS,
  type AgentOptions,
  type OrchestratorArchive,
  type OrchestratorHome,
  type SessionAgentChoice,
  type SessionSummary,
} from '@app/protocol';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { toSessionSummary } from '../sessions/mappers.js';
import { type Actor, MAX_LISTED_SESSIONS, SessionsService } from '../sessions/sessions.service.js';
import { findOrchestratorSession } from './orchestrator-session.js';

/** Outcome of {@link OrchestratorService.ensure}. */
export interface EnsuredOrchestrator {
  /** The home, with the current conversation. */
  home: OrchestratorHome;
  /** True when this call created the conversation. */
  created: boolean;
}

/** Manages the permanent conversation at a project owner's orchestrator home. */
@Injectable()
export class OrchestratorService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
  ) {}

  /**
   * Reads the current conversation and suggestions without starting anything.
   * @param actor - Signed-in owner.
   * @param projectId - Project id.
   * @returns The home, with a null session before first open.
   */
  async home(actor: Actor, projectId: string): Promise<OrchestratorHome> {
    await this.sessions.requireScope(actor, projectId);
    const row = await findOrchestratorSession(this.db, actor.id, projectId);
    return this.homeOf(projectId, row === undefined ? null : toSessionSummary(row));
  }

  /**
   * Creates the dormant conversation on first open, or returns the current one.
   * @param actor - Signed-in owner.
   * @param projectId - Project id.
   * @returns The current conversation and suggestions.
   */
  async open(actor: Actor, projectId: string): Promise<OrchestratorHome> {
    await this.sessions.requireScope(actor, projectId);
    return this.db.transaction().execute(async (tx) => {
      await this.sessions.lockCreation(tx);
      const current = await findOrchestratorSession(tx, actor.id, projectId);
      return current === undefined
        ? this.newConversation(tx, actor, projectId)
        : this.homeOf(projectId, toSessionSummary(current));
    });
  }

  /**
   * Starts the conversation on demand, creating it for clients which did
   * not open it first. An existing history keeps its agent settings.
   * @param actor - Signed-in owner.
   * @param projectId - Project id.
   * @param choice - Agent fields explicitly chosen for the first start.
   * @param expectedId - Conversation the client wants to start, when known.
   * @param agentOptions - Agent options chosen for the first start; absent: none.
   * @returns The home and whether a conversation was created.
   */
  async ensure(
    actor: Actor,
    projectId: string,
    choice: SessionAgentChoice,
    expectedId?: string,
    agentOptions?: AgentOptions,
  ): Promise<EnsuredOrchestrator> {
    await this.sessions.requireScope(actor, projectId);
    const { home, created, started } = await this.db.transaction().execute(async (tx) => {
      await this.sessions.lockCreation(tx);
      const current = await findOrchestratorSession(tx, actor.id, projectId);
      if (expectedId !== undefined && current?.id !== expectedId) {
        throw new ConflictException(
          'The orchestrator conversation changed. Reload it and try again.',
        );
      }
      if (current === undefined) {
        const started = await this.sessions.createIn(
          tx,
          actor,
          {
            name: SESSION_ROLE_LABELS.orchestrator,
            repoUrl: null,
            projectId,
            role: 'orchestrator',
            title: null,
            parentSessionId: null,
            ...(agentOptions === undefined ? {} : { agentOptions }),
          },
          choice,
        );
        return { home: await this.currentHome(tx, actor, projectId), created: true, started };
      }
      const sandboxId = await this.sessions.startOrchestratorIn(
        tx,
        actor,
        current,
        choice,
        agentOptions,
      );
      return {
        home: await this.currentHome(tx, actor, projectId),
        created: false,
        started: sandboxId === null ? null : { sandboxId, sessionId: current.id, projectId },
      };
    });
    if (started !== null) this.sessions.notifyCreated(started);
    return { home, created };
  }

  /**
   * Archives the confirmed conversation, queues its stop, and replaces it
   * with a dormant one in the same transaction. A repeated confirmation
   * returns the current conversation without clearing it.
   * @param actor - Signed-in owner.
   * @param projectId - Project id.
   * @param sessionId - Conversation the owner confirmed clearing.
   * @returns The current conversation and suggestions.
   */
  async clear(actor: Actor, projectId: string, sessionId: string): Promise<OrchestratorHome> {
    await this.sessions.requireScope(actor, projectId);
    const { home, stopping } = await this.db.transaction().execute(async (tx) => {
      await this.sessions.lockCreation(tx);
      const current = await findOrchestratorSession(tx, actor.id, projectId);
      if (current === undefined || current.id !== sessionId) {
        const previous = await tx
          .selectFrom('sessions')
          .select('id')
          .where('id', '=', sessionId)
          .where('owner_id', '=', actor.id)
          .where('project_id', '=', projectId)
          .where('role', '=', 'orchestrator')
          .where('archived_at', 'is not', null)
          .executeTakeFirst();
        if (previous !== undefined && current !== undefined) {
          return { home: this.homeOf(projectId, toSessionSummary(current)), stopping: null };
        }
        throw new ConflictException(
          'The orchestrator conversation changed. Reload it and try again.',
        );
      }
      await this.sandboxes.requestWorkspaceRetirement(tx, current.sandbox_id);
      const stopping = await this.sessions.stopIn(tx, current.id, actor.id);
      await tx
        .updateTable('sessions')
        .set({ archived_at: new Date(), updated_at: new Date() })
        .where('id', '=', current.id)
        .execute();
      return { home: await this.newConversation(tx, actor, projectId), stopping };
    });
    if (stopping !== null) this.sessions.notifyStopping(sessionId, stopping);
    return home;
  }

  /**
   * Lists archived conversations of the project, most recently cleared first.
   * @param actor - Signed-in owner.
   * @param projectId - Project id.
   * @returns Up to the usual session list limit of history links.
   */
  async archive(actor: Actor, projectId: string): Promise<OrchestratorArchive> {
    await this.sessions.requireScope(actor, projectId);
    const rows = await this.db
      .selectFrom('sessions')
      .select(['id', 'archived_at'])
      .where('project_id', '=', projectId)
      .where('owner_id', '=', actor.id)
      .where('role', '=', 'orchestrator')
      .where('archived_at', 'is not', null)
      .orderBy('archived_at', 'desc')
      .orderBy('id', 'desc')
      .limit(MAX_LISTED_SESSIONS)
      .execute();
    return rows.flatMap(({ id, archived_at }) =>
      archived_at === null ? [] : [{ sessionId: id, archivedAt: archived_at.toISOString() }],
    );
  }

  private async newConversation(
    tx: Tx,
    actor: Actor,
    projectId: string,
  ): Promise<OrchestratorHome> {
    await this.sessions.createDormantOrchestrator(tx, actor, projectId);
    return this.currentHome(tx, actor, projectId);
  }

  private async currentHome(tx: Tx, actor: Actor, projectId: string): Promise<OrchestratorHome> {
    const current = await findOrchestratorSession(tx, actor.id, projectId);
    if (current === undefined) throw new Error('Current orchestrator conversation was not stored');
    return this.homeOf(projectId, toSessionSummary(current));
  }

  private homeOf(projectId: string, session: SessionSummary | null): OrchestratorHome {
    return { projectId, session, suggestions: [...DEFAULT_ORCHESTRATOR_SUGGESTIONS] };
  }
}
