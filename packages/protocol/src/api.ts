import { z } from 'zod';
import {
  AgentDriverIdSchema,
  IdSchema,
  MAX_PROMPT_LENGTH,
  MAX_SESSION_NAME_LENGTH,
  RepoUrlSchema,
  TimestampSchema,
} from './common.js';
import { SessionEventSchema } from './events.js';
import { SandboxStatusSchema, SessionStatusSchema } from './status.js';

/*
 * REST API request and response bodies. All routes live under `/api`.
 */

/** Schema of `POST /api/auth/login`. */
export const LoginRequestSchema = z.object({
  email: z.email().max(320),
  password: z.string().min(1).max(1024),
});

/** Body of `POST /api/auth/login`. */
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

/** Schema of the authenticated user returned by `GET /api/auth/me` and login. */
export const MeSchema = z.object({ id: IdSchema, email: z.string() });

/** The authenticated user. */
export type Me = z.infer<typeof MeSchema>;

/** Schema of `POST /api/sessions`. */
export const CreateSessionRequestSchema = z.object({
  name: z.string().trim().min(1).max(MAX_SESSION_NAME_LENGTH),
  repoUrl: RepoUrlSchema.nullish().transform((value) => value ?? null),
  driver: AgentDriverIdSchema.default('fake'),
});

/** Body of `POST /api/sessions`. */
export type CreateSessionRequest = z.input<typeof CreateSessionRequestSchema>;

/** Schema of `POST /api/sessions/:id/prompts`. */
export const PromptRequestSchema = z.object({
  text: z.string().trim().min(1).max(MAX_PROMPT_LENGTH),
});

/** Body of `POST /api/sessions/:id/prompts`. */
export type PromptRequest = z.infer<typeof PromptRequestSchema>;

/** Schema of `POST /api/sessions/:id/permissions/:requestId`. */
export const PermissionAnswerRequestSchema = z.object({
  decision: z.enum(['allow', 'deny']),
  /** Option chosen among the request's options; defaults to the first matching one. */
  optionId: z
    .string()
    .min(1)
    .nullish()
    .transform((value) => value ?? null),
});

/** Body of `POST /api/sessions/:id/permissions/:requestId`. */
export type PermissionAnswerRequest = z.input<typeof PermissionAnswerRequestSchema>;

/** Schema of a sandbox as returned by the API. */
export const SandboxSummarySchema = z.object({
  id: IdSchema,
  status: SandboxStatusSchema,
  provider: z.string(),
  /** Provider resource name (the Docker container name for the Docker provider). */
  providerRef: z.string().nullable(),
  runnerConnected: z.boolean(),
  statusReason: z.string().nullable(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

/** A sandbox as returned by the API. */
export type SandboxSummary = z.infer<typeof SandboxSummarySchema>;

/** Schema of a session as returned by the API. */
export const SessionSummarySchema = z.object({
  id: IdSchema,
  name: z.string(),
  status: SessionStatusSchema,
  driver: AgentDriverIdSchema,
  repoUrl: z.string().nullable(),
  sandboxId: IdSchema.nullable(),
  /** Highest seq stored for this session. */
  lastSeq: z.int().min(0),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

/** A session as returned by the API. */
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/** Schema of `GET /api/sessions/:id`: a session with its sandbox. */
export const SessionDetailSchema = SessionSummarySchema.extend({
  sandbox: SandboxSummarySchema.nullable(),
});

/** A session with its sandbox. */
export type SessionDetail = z.infer<typeof SessionDetailSchema>;

/** Schema of `GET /api/sessions/:id/events?after=&limit=`. */
export const EventsPageSchema = z.object({
  events: z.array(SessionEventSchema),
  /** Pass as `after` to get the next page; equals the last returned seq. */
  nextAfter: z.int().min(0),
  /** True when more events exist after this page. */
  hasMore: z.boolean(),
});

/** A page of session events. */
export type EventsPage = z.infer<typeof EventsPageSchema>;

/** Schema of the response to `POST /api/sessions/:id/prompts` and other commands. */
export const CommandAcceptedSchema = z.object({ commandId: IdSchema });

/** Response to a request that queued a runner command. */
export type CommandAccepted = z.infer<typeof CommandAcceptedSchema>;

/** Schema of an API error body. */
export const ApiErrorSchema = z.object({
  statusCode: z.int(),
  error: z.string(),
  message: z.string(),
});

/** An API error body. */
export type ApiError = z.infer<typeof ApiErrorSchema>;

/**
 * SSE event names used by `GET /api/sessions/:id/stream`.
 *
 * @remarks
 * `session-event` frames carry `id: <seq>` and a {@link SessionEvent} JSON
 * body; they are replayed after `Last-Event-ID`. `status` frames carry a
 * {@link SessionDetail} snapshot and have no id: they are sent on connect and
 * whenever the session or its sandbox changes, and are never replayed.
 */
export const SSE_EVENT_NAMES = { sessionEvent: 'session-event', status: 'status' } as const;

/** Schema of an entry of `GET /api/drivers`. */
export const DriverInfoSchema = z.object({
  id: AgentDriverIdSchema,
  /** Whether new sessions can use this driver on this server. */
  available: z.boolean(),
  /** Why the driver is unavailable, or null. */
  reason: z.string().nullable(),
});

/** An agent driver and whether this server can use it. */
export type DriverInfo = z.infer<typeof DriverInfoSchema>;
