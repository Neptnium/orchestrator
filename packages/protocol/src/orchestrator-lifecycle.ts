import { z } from 'zod';
import { IdSchema } from './common.js';

/** The current conversation the owner confirmed clearing. */
export const ClearOrchestratorRequestSchema = z.strictObject({ sessionId: IdSchema });

/** Body of `POST /api/projects/:id/orchestrator/clear`. */
export type ClearOrchestratorRequest = z.infer<typeof ClearOrchestratorRequestSchema>;

/** The freshly allocated sandbox for an existing conversation. */
export const SessionRestartedPayloadSchema = z.object({ sandboxId: IdSchema });

/** Maximum UTF-16 code units of prior chat text sent on a restart. */
export const MAX_ORCHESTRATOR_RESTART_CONTEXT = 12_000;

/** A bounded excerpt of earlier turns, passed only to the replacement agent. */
export const OrchestratorRestartContextSchema = z
  .string()
  .min(1)
  .max(MAX_ORCHESTRATOR_RESTART_CONTEXT);

/** Archived conversations, newest first. Each history has its original session URL. */
export const OrchestratorArchiveSchema = z.array(
  z.object({
    sessionId: IdSchema,
    archivedAt: z.iso.datetime(),
  }),
);

/** Body of `GET /api/projects/:id/orchestrator/archive`. */
export type OrchestratorArchive = z.infer<typeof OrchestratorArchiveSchema>;
