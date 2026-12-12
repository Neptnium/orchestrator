import {
  EventPayloadSchemas,
  IdSchema,
  LocalIdSchema,
  TimestampSchema,
  type SessionEvent,
} from '@app/protocol';
import { z } from 'zod';

const envelope = { seq: z.int().positive(), ts: TimestampSchema };

/** Bounded script metadata retained when the event log is compacted. */
export const ScriptRecoverySchema = z.object({
  // Only the latest Setup run is needed by setupProgress.
  setup: z
    .array(
      z.discriminatedUnion('type', [
        z.object({
          ...envelope,
          type: z.literal('script.started'),
          payload: EventPayloadSchemas['script.started'],
        }),
        z.object({
          ...envelope,
          type: z.literal('script.finished'),
          payload: EventPayloadSchemas['script.finished'],
        }),
      ]),
    )
    .max(2),
  open: z.array(z.object({ runId: LocalIdSchema, startedAt: TimestampSchema })).max(2),
  lastCueCommandId: IdSchema.optional(),
  setupErrorEmitted: z.boolean(),
});

/** Script state from the checkpoint and the rest of the session's event log. */
export type ScriptRecovery = z.infer<typeof ScriptRecoverySchema>;

/**
 * Updates script recovery without keeping completed output or old runs.
 *
 * @param recovery - Checkpoint data being updated.
 * @param event - Next event in session sequence order.
 */
export function summarizeScriptEvent(recovery: ScriptRecovery, event: SessionEvent): void {
  switch (event.type) {
    case 'script.started': {
      const { runId, origin } = event.payload;
      recovery.open.push({ runId, startedAt: event.ts });
      if (origin.kind === 'setup') recovery.setup = [event];
      if (origin.kind === 'cue') recovery.lastCueCommandId = origin.commandId;
      break;
    }
    case 'script.finished':
      recovery.open = recovery.open.filter(({ runId }) => runId !== event.payload.runId);
      if (recovery.setup[0]?.payload.runId === event.payload.runId) {
        recovery.setup[1] = { ...event, payload: { ...event.payload, output: '' } };
      }
      break;
    case 'agent.error':
      if (event.payload.code === 'setup_failed') recovery.setupErrorEmitted = true;
      break;
    case 'session.detached':
      recovery.open = [];
      break;
  }
}
