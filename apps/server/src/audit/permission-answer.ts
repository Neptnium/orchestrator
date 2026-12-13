import type { PermissionAnswerRequest } from '@app/protocol';
import type { PermissionAnswerQueued } from '../sessions/sessions.service.js';
import type { PendingAuditEntry } from './audit-record.js';
import type { AuditService } from './audit.service.js';

/**
 * Audits the decision submitted and the option actually queued by an answer.
 * Stores ids and channel details for attribution while keeping the prompt private.
 *
 * @param audit - Audit log.
 * @param entry - Actor, session and request origin.
 * @param requestId - Permission request id.
 * @param answer - Decision and option submitted by the caller.
 * @param work - Queues the answer if the request is still open.
 * @returns The answer that was queued.
 */
export function auditPermissionAnswer(
  audit: AuditService,
  entry: Pick<PendingAuditEntry, 'actor' | 'target' | 'origin' | 'metadata'>,
  requestId: string,
  answer: PermissionAnswerRequest,
  work: () => Promise<PermissionAnswerQueued>,
): Promise<PermissionAnswerQueued> {
  return audit.audited(
    {
      ...entry,
      action: answer.decision === 'allow' ? 'permission.approve' : 'permission.deny',
      metadata: {
        ...entry.metadata,
        requestId,
        optionId: answer.optionId,
        submitted: answer.decision,
      },
    },
    work,
    (queued) => ({
      action: queued.decision === 'allow' ? 'permission.approve' : 'permission.deny',
      metadata: { optionId: queued.optionId },
    }),
  );
}
