import { grantedComputeLimits } from '../sandboxes/resource-requests.service.js';
import {
  type AgentDriverId,
  type SandboxSummary,
  SESSION_AUTOMATION_OFF,
  type SessionDetail,
  type SessionSummary,
} from '@app/protocol';
import type { SandboxRow } from '../db/schema.js';
import { agentOptionsField } from './agent-options.js';
import { toSessionPullRequestSummary } from '../pull-requests/pull-request-mapping.js';
import type { SessionSummaryRow } from './session-query.js';
import {
  activityWithSandbox,
  RUNNER_STALE_MS,
  toWorkerReport,
} from '../worker-reports/worker-report-store.js';

/**
 * A runner that has not been heard from for this long is shown as
 * disconnected even if its row still says connected (server crashed without
 * clearing the flag).
 */
export { RUNNER_STALE_MS };

/**
 * Converts a `sandboxes` row to its API shape.
 *
 * @param row - Database row.
 * @param now - Current time, for the staleness check.
 * @returns The API representation.
 */
export function toSandboxSummary(row: SandboxRow, now = Date.now()): SandboxSummary {
  const lastSeen = row.runner_last_seen_at?.getTime() ?? 0;
  return {
    id: row.id,
    status: row.status,
    provider: row.provider,
    providerRef: row.provider_ref,
    runnerConnected: row.runner_connected && now - lastSeen < RUNNER_STALE_MS,
    statusReason: row.status_reason,
    buildLog: row.image_build_log,
    computeLimits: grantedComputeLimits(row),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * Converts a session row to its API shape.
 *
 * @remarks
 * `activity` and `lastActivityAt` start with the event log projection.
 * Sandbox liveness can replace live activity while failures and stops
 * retain their event-log state. `pullRequest` comes from the session's row in
 * `pull_requests`, joined by `selectSessions` (null while none is linked).
 *
 * @param row - Row read by `selectSessions`.
 * @returns The API representation.
 */
export function toSessionSummary(row: SessionSummaryRow): SessionSummary {
  const handoffPending = row.can_write === true && row.handoff_pending === true;
  const activity = activityWithSandbox(
    row.activity,
    row.activity_sandbox_status,
    row.activity_runner_connected === true,
    row.activity_runner_seen_at,
    Date.now(),
  );
  const latestWorkerReport =
    row.report_id === null || row.report_state === null || row.report_created_at === null
      ? undefined
      : toWorkerReport({
          id: row.report_id,
          state: row.report_state,
          note: row.report_note,
          pr_url: row.report_pr_url,
          waiting_for_ms: row.report_waiting_for_ms,
          created_at: row.report_created_at,
        });
  return {
    id: row.id,
    ownerId: row.owner_id,
    canWrite: handoffPending ? false : (row.can_write ?? undefined),
    writeDeniedReason: handoffPending
      ? 'handoff_pending'
      : row.can_write === false
        ? 'not_collaborator'
        : undefined,
    name: row.name,
    accountOrganizationId: row.agent_account_organization_id,
    accountSelectionSeq: row.agent_account_selection_seq,
    accountId: row.agent_account_selected_by === row.owner_id ? row.agent_account_id : null,
    status: row.status,
    driver: row.driver as AgentDriverId,
    repoUrl: row.repo_url,
    sandboxId: row.sandbox_id,
    lastSeq: row.last_seq,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    projectId: row.project_id,
    role: row.role,
    title: row.title,
    branch: row.branch,
    parentSessionId: row.parent_session_id,
    pinnedAt: row.personal_pinned_at?.toISOString() ?? null,
    archivedAt: row.archived_at?.toISOString() ?? null,
    model: row.model,
    effort: row.effort,
    approvalMode: row.approval_mode,
    ...agentOptionsField(row.agent_options),
    activity,
    ...(latestWorkerReport === undefined ? {} : { latestWorkerReport }),
    lastActivityAt: (activity !== row.activity && row.activity_sandbox_updated_at !== null
      ? row.activity_sandbox_updated_at
      : row.last_activity_at
    ).toISOString(),
    pullRequest: toSessionPullRequestSummary(row),
    automation: { ...SESSION_AUTOMATION_OFF, ...row.automation },
  };
}

/**
 * Converts a session row and its sandbox row to the detailed API shape.
 *
 * @param session - Session row.
 * @param sandbox - Sandbox row, if the session has one.
 * @returns The API representation.
 */
export function toSessionDetail(
  session: SessionSummaryRow,
  sandbox: SandboxRow | undefined,
): SessionDetail {
  return {
    ...toSessionSummary(session),
    modelGatewayApi: session.model_gateway_api,
    sandbox: sandbox === undefined ? null : toSandboxSummary(sandbox),
  };
}
