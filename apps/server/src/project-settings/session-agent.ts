import {
  type AgentEffort,
  type ApprovalMode,
  capWorkerApprovalMode,
  DEFAULT_WORKER_AUTOMATION,
  type OrchestratorToolRequest,
  type ProjectSettings,
  type ReviewerAgent,
  type RoleAgent,
  SESSION_AUTOMATION_OFF,
  type SessionAgentChoice,
  type SessionAutomation,
  type SessionRole,
} from '@app/protocol';

/*
 * How each way of creating a session turns what it chose into a
 * `SessionAgentChoice` for `resolveSessionAgent` (docs/protocol.md,
 * "Agents", the creation table). `POST /api/sessions` and the
 * orchestrator's home read the raw body with `chosenAgentFields`; the other
 * rows are here so the server paths that create those sessions apply the
 * same rule.
 */

/** Agent fields a session writes in `session.created` and sends in `session.attach`. */
export interface SessionAgentFields {
  /** Model, when not the driver's default. */
  model?: string;
  /** Effort, when not the default. */
  effort?: AgentEffort;
  /** Approval mode, when chosen or inherited from a project. */
  approvalMode?: ApprovalMode;
  /**
   * The project's "Agent merges" for a worker, when not `off`: the runner
   * then tells the agent about `orch-merge`. The server still decides each
   * merge by the setting of the moment.
   */
  agentMerges?: 'ask' | 'auto';
}

/**
 * Picks the agent fields a new session writes in `session.created` and
 * sends in `session.attach`.
 *
 * @remarks
 * A null model or effort is the default, which an absent field already
 * says. The approval mode is written when the session chose it or belongs
 * to a project (whose role agent names one); a session without project
 * that did not choose one writes none, exactly as before project settings.
 *
 * @param agent - The resolved agent.
 * @param choice - What the creation chose.
 * @param inProject - Whether the session belongs to a project.
 * @returns The fields to write.
 */
export function sessionAgentFields(
  agent: RoleAgent,
  choice: SessionAgentChoice,
  inProject: boolean,
): SessionAgentFields {
  return {
    ...(agent.model === null ? {} : { model: agent.model }),
    ...(agent.effort === null ? {} : { effort: agent.effort }),
    ...(agent.driver === 'aider' || inProject || choice.approvalMode !== undefined
      ? { approvalMode: agent.approvalMode }
      : {}),
  };
}

/**
 * Returns the automation toggles a new session starts with.
 *
 * @remarks
 * A worker starts with its project's `workerAutomation` (the General tab's
 * "Auto review PRs" among them), a worker without project with
 * `DEFAULT_WORKER_AUTOMATION`, and other roles with every toggle off.
 *
 * @param settings - The project's settings, or null without project.
 * @param role - The session's role.
 * @returns The toggles.
 */
export function initialSessionAutomation(
  settings: ProjectSettings | null,
  role: SessionRole,
): SessionAutomation {
  if (role !== 'worker') return { ...SESSION_AUTOMATION_OFF };
  return { ...(settings?.workerAutomation ?? DEFAULT_WORKER_AUTOMATION) };
}

/**
 * The choice of an orchestrator's `create_worker`: its non-null driver,
 * model and effort (a null there is "not chosen", not "the default"),
 * and an approval mode it asked for, capped by the orchestrator's.
 *
 * @remarks
 * Without a requested mode the worker is a new session that chose none:
 * the server gives it the project role's mode, or Auto lowered to the
 * workspace's maximum, and never more than its parent's (the
 * orchestrator's) mode (`newSessionApprovalMode`, `SessionsService.createIn`).
 *
 * @param request - The tool request.
 * @param orchestratorMode - Approval mode of the calling orchestrator.
 * @returns The choice, ready to resolve against the project's worker agent.
 */
export function createWorkerChoice(
  request: Pick<
    Extract<OrchestratorToolRequest, { op: 'create_worker' }>,
    'driver' | 'model' | 'effort' | 'approvalMode'
  >,
  orchestratorMode: ApprovalMode,
): SessionAgentChoice {
  return {
    ...(request.driver === null ? {} : { driver: request.driver }),
    ...(request.model === null ? {} : { model: request.model }),
    ...(request.effort === null ? {} : { effort: request.effort }),
    ...(request.approvalMode === null
      ? {}
      : { approvalMode: capWorkerApprovalMode(request.approvalMode, orchestratorMode) }),
  };
}

/**
 * The choice of a review run: `RequestReviewRequest.agent` when given.
 *
 * @param agent - The agent the request named, or null.
 * @returns Its driver, model and effort, or nothing (the reviewer agent).
 */
export function reviewRunChoice(agent: ReviewerAgent | null): SessionAgentChoice {
  return agent === null ? {} : { driver: agent.driver, model: agent.model, effort: agent.effort };
}
