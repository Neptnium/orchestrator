import { z } from 'zod';
import { IdSchema, MAX_SESSION_TITLE_LENGTH, SeqSchema, TimestampSchema } from './common.js';

/** Executable available to workers inside the sandbox. */
export const WORKER_REPORT_COMMAND = 'orch-report';

/** Coordination states a worker can report. */
export const WorkerReportStateSchema = z.enum([
  'checkpoint',
  'needs_input',
  'stuck',
  'done',
  'waiting',
  'blocked',
]);

/** A worker's explicit coordination state. */
export type WorkerReportState = z.infer<typeof WorkerReportStateSchema>;

/** Maximum number of characters in a worker's report note. */
export const MAX_WORKER_REPORT_NOTE_LENGTH = 1000;

/** Shortest declared wait, in milliseconds. */
export const MIN_WORKER_REPORT_WAIT_MS = 60_000;

/** Longest declared wait, in milliseconds. */
export const MAX_WORKER_REPORT_WAIT_MS = 24 * 60 * 60_000;

/** Fields a worker submits about its progress, before assigning a receipt ID. */
export const WorkerReportInputSchema = z
  .strictObject({
    state: WorkerReportStateSchema,
    note: z
      .string()
      .trim()
      .min(1)
      .refine((text) => Array.from(text).length <= MAX_WORKER_REPORT_NOTE_LENGTH, {
        error: 'A report note can contain at most 1000 characters',
      })
      .optional(),
    prUrl: z
      .url({ protocol: /^https$/ })
      .max(500)
      .refine((url) => {
        const parsed = URL.parse(url);
        return parsed !== null && parsed.username === '' && parsed.password === '';
      }, 'Use an HTTPS pull request URL without credentials')
      .optional(),
    waitingForMs: z.int().min(MIN_WORKER_REPORT_WAIT_MS).max(MAX_WORKER_REPORT_WAIT_MS).optional(),
  })
  .refine((report) => report.waitingForMs === undefined || report.state === 'waiting', {
    path: ['waitingForMs'],
    error: 'A duration is allowed only for a waiting report',
  });

/** Data passed from the sandbox command to the runner. */
export type WorkerReportInput = z.infer<typeof WorkerReportInputSchema>;

/** Payload of a worker report recorded in the runner's event log. */
export const WorkerReportPayloadSchema = WorkerReportInputSchema.safeExtend({ id: IdSchema });

/** A report and its stable receipt ID. */
export type WorkerReportPayload = z.infer<typeof WorkerReportPayloadSchema>;

/** Latest or historical report exposed to session readers. */
export const WorkerReportSchema = WorkerReportPayloadSchema.safeExtend({
  createdAt: z.iso.datetime({ offset: true }),
});

/** A report with the time when it was recorded. */
export type WorkerReport = z.infer<typeof WorkerReportSchema>;

/** JSON line in a batch prompt, including the reporting worker's identity. */
export const WorkerReportPromptRowSchema = WorkerReportSchema.safeExtend({
  sessionId: IdSchema,
  title: z.string().min(1).max(MAX_SESSION_TITLE_LENGTH),
});

/** Activity observed by the runner at a structured agent state change. */
export const WorkerActivityStateSchema = z.enum([
  'active',
  'idle',
  'waiting_input',
  'blocked',
  'exited',
]);

/** The agent's activity, independent of whether the sandbox is connected. */
export type WorkerActivityState = z.infer<typeof WorkerActivityStateSchema>;

/** Activity payload persisted alongside the structured events that triggered it. */
export const WorkerActivityPayloadSchema = z.object({
  state: WorkerActivityStateSchema,
  exitReason: z.enum(['detached', 'driver_error']).optional(),
});

/** Sequenced report or activity frame sent through the ordinary event acknowledgement path. */
export const WorkerUpdateMessageSchema = z.object({
  type: z.literal('worker.update'),
  sessionId: IdSchema,
  event: z.discriminatedUnion('type', [
    z.object({
      type: z.literal('worker.report'),
      seq: SeqSchema,
      ts: TimestampSchema,
      payload: WorkerReportPayloadSchema,
    }),
    z.object({
      type: z.literal('worker.activity'),
      seq: SeqSchema,
      ts: TimestampSchema,
      payload: WorkerActivityPayloadSchema,
    }),
  ]),
});
