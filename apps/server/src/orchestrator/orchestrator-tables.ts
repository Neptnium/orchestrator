import type {
  OrchestratorToolOp,
  OrchestratorToolResult,
  SessionActivity,
  SessionStatus,
} from '@app/protocol';
import type { ColumnType } from 'kysely';
import type { GeneratedTimestamp } from '../db/schema.js';

/**
 * Table `orchestrator_requests`: the answer of each orchestrator tool request
 * that changed something, kept so that a repeated request acts once.
 */
export interface OrchestratorRequestsTable {
  /** The orchestrator session that asked. */
  session_id: string;
  /** The request id its runner chose. */
  request_id: string;
  op: OrchestratorToolOp;
  /** SHA-256 of the request, to refuse the same id for another request. */
  request_digest: string;
  /** The `OrchestratorToolResult` answered, as JSON. */
  result: ColumnType<OrchestratorToolResult, string, never>;
  created_at: GeneratedTimestamp;
}

/**
 * Table `orchestrator_worker_cursors`: how far the waiting-worker link has
 * read the log of a worker that has a parent.
 */
export interface OrchestratorWorkerCursorsTable {
  worker_session_id: string;
  /** Every event of the worker up to this seq was folded. */
  checked_seq: number;
  /** Status the worker's events give at `checked_seq`. */
  status: SessionStatus;
  /** Activity the worker's events give at `checked_seq`. */
  activity: SessionActivity;
}
