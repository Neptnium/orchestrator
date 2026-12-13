import { z } from 'zod';
import { IdSchema } from './common.js';

/** Largest published snapshot of TCP listeners in one sandbox. */
export const PREVIEW_MAX_PORTS = 128;
/** Largest decoded payload of a preview.data message. */
export const PREVIEW_CHUNK_BYTES = 16 * 1024;
/** Largest upload or download of an ordinary preview request. */
export const PREVIEW_MAX_BODY_BYTES = 32 * 1024 ** 2;
/** Maximum simultaneous previews (HTTP and WebSocket) of one session. */
export const PREVIEW_MAX_STREAMS = 16;
/** Time an unanswered or stalled stream may stay open. */
export const PREVIEW_IDLE_MS = 60_000;
/** Path the preview listener reserves for one-time grant exchange. */
export const PREVIEW_GRANT_PATH = '/.well-known/orch-preview-grant';

/** One TCP port, including unprivileged and privileged listeners. */
export const PreviewPortSchema = z.number().int().min(1).max(65535);

/** Response schema of the session list-ports route. */
export const PreviewPortsSchema = z.object({
  ports: z.array(PreviewPortSchema).max(PREVIEW_MAX_PORTS),
});

/** Currently available port numbers, in order. */
export type PreviewPorts = z.infer<typeof PreviewPortsSchema>;

/** Request to start an authenticated preview navigation. */
export const PreviewGrantInputSchema = z.object({
  port: PreviewPortSchema,
});

/** A short-lived, one-use navigation URL returned by grant issuance. */
export const PreviewGrantSchema = z.object({ url: z.url() });

/** Response of the grant issuance route. */
export type PreviewGrant = z.infer<typeof PreviewGrantSchema>;

const stream = { streamId: IdSchema };
const headerName = z
  .string()
  .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)
  .max(128);
const headerValue = z
  .string()
  .regex(/^[\t\x20-\x7e\x80-\xff]*$/)
  .max(8192);
const headers = z
  .array(z.tuple([headerName, headerValue]))
  .max(96)
  .refine(
    (pairs) =>
      pairs.reduce((size, [name, value]) => size + name.length + value.length + 4, 0) <= 16 * 1024,
  );

/** A complete sandbox port snapshot, replaced on change or reconnect. */
export const PreviewPortsMessageSchema = z.object({
  type: z.literal('preview.ports'),
  ports: z.array(PreviewPortSchema).max(PREVIEW_MAX_PORTS),
});

/** Server request to forward one HTTP request or WebSocket upgrade. */
export const PreviewOpenMessageSchema = z.object({
  type: z.literal('preview.open'),
  ...stream,
  sessionId: IdSchema,
  port: PreviewPortSchema,
  method: z
    .string()
    .regex(/^[A-Z]+$/)
    .max(32),
  path: z
    .string()
    .regex(/^\/(?![/\\])[!-~]*$/)
    .max(8192)
    .refine((path) => !path.includes('#') && !path.includes('\\')),
  headers,
  body: z.boolean(),
  upgrade: z.boolean(),
});

/** The upstream HTTP request is ready to accept the first body chunk. */
export const PreviewReadyMessageSchema = z.object({ type: z.literal('preview.ready'), ...stream });

/** Final upstream response headers, including a successful 101 handshake. */
export const PreviewHeadersMessageSchema = z.object({
  type: z.literal('preview.headers'),
  ...stream,
  status: z.union([z.literal(101), z.number().int().min(200).max(599)]),
  headers,
});

/** A base64 body or upgraded stream chunk. */
export const PreviewDataMessageSchema = z.object({
  type: z.literal('preview.data'),
  ...stream,
  data: z
    .base64()
    .min(4)
    .max(4 * Math.ceil(PREVIEW_CHUNK_BYTES / 3)),
});

/** Credit for the next chunk, granted after the last write completes. */
export const PreviewAckMessageSchema = z.object({ type: z.literal('preview.ack'), ...stream });
/** End of input in one direction. */
export const PreviewEndMessageSchema = z.object({ type: z.literal('preview.end'), ...stream });
/** Closes the whole stream, in either direction. */
export const PreviewAbortMessageSchema = z.object({
  type: z.literal('preview.abort'),
  ...stream,
  reason: z.enum(['closed', 'unavailable', 'timeout', 'body_too_large', 'invalid']),
});

/** A request to open a tunnel. */
export type PreviewOpenMessage = z.infer<typeof PreviewOpenMessageSchema>;
/** A response's status and headers. */
export type PreviewHeadersMessage = z.infer<typeof PreviewHeadersMessageSchema>;
/** Transport messages shared by both tunnel endpoints. */
export type PreviewSignal =
  | z.infer<typeof PreviewDataMessageSchema>
  | z.infer<typeof PreviewAckMessageSchema>
  | z.infer<typeof PreviewEndMessageSchema>
  | z.infer<typeof PreviewAbortMessageSchema>;
/** An abort reason safe to expose to the preview client. */
export type PreviewAbortReason = z.infer<typeof PreviewAbortMessageSchema>['reason'];
