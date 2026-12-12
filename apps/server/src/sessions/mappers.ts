import {
  type AgentDriverId,
  nextSessionActivity,
  type SandboxSummary,
  SESSION_AUTOMATION_OFF,
  type SessionDetail,
  type SessionSummary,
} from '@app/protocol';
import type { SandboxRow, SessionRow } from '../db/schema.js';

/**
 * A runner that has not been heard from for this long is shown as
 * disconnected even if its row still says connected (server crashed without
 * clearing the flag).
 */
export const RUNNER_STALE_MS = 45_000;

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
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * Converts a `sessions` row to its API shape.
 *
 * @remarks
 * Projects, roles, titles, branches, pins, archives, pull requests and
 * automation toggles are not stored yet: their fields carry the protocol's
 * defaults. The activity is derived from the status alone, and the last
 * activity is the row's last update.
 *
 * @param row - Database row.
 * @returns The API representation.
 */
export function toSessionSummary(row: SessionRow): SessionSummary {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    driver: row.driver as AgentDriverId,
    repoUrl: row.repo_url,
    sandboxId: row.sandbox_id,
    lastSeq: row.last_seq,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    projectId: null,
    role: 'worker',
    title: null,
    branch: null,
    parentSessionId: null,
    pinnedAt: null,
    archivedAt: null,
    model: row.model,
    effort: row.effort,
    approvalMode: row.approval_mode,
    activity: nextSessionActivity('idle', row.status, null),
    lastActivityAt: row.updated_at.toISOString(),
    pullRequest: null,
    automation: { ...SESSION_AUTOMATION_OFF },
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
  session: SessionRow,
  sandbox: SandboxRow | undefined,
): SessionDetail {
  return {
    ...toSessionSummary(session),
    sandbox: sandbox === undefined ? null : toSandboxSummary(sandbox),
  };
}
