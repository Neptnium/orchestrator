import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common.js';

/** Resource kinds the sidebar can pin. */
export const PinKindSchema = z.enum(['project', 'session']);

/** Resource kind of a sidebar pin. */
export type PinKind = z.infer<typeof PinKindSchema>;

/** Route parameters identifying a resource to pin or unpin. */
export const PinResourceSchema = z.object({
  kind: PinKindSchema,
  id: IdSchema,
});

/** Metadata for one of the caller's sidebar pins. */
export const PinSchema = PinResourceSchema.extend({
  pinnedAt: TimestampSchema,
  position: z.number().int().min(0).nullable(),
});

/** A personal sidebar pin. A null position uses the sidebar's default order. */
export type Pin = z.infer<typeof PinSchema>;

/** Response of `GET /api/pins`, containing only the caller's visible pins. */
export const PinListSchema = z.array(PinSchema);

const orderedIds = z
  .array(IdSchema)
  .min(1)
  .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, {
    error: 'A resource can occur only once in the pin order',
  });

/** Body of `PATCH /api/pins/order`, which orders pins within one sidebar group. */
export const ReorderPinsSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('project'), ids: orderedIds }),
  z.strictObject({
    kind: z.literal('session'),
    projectId: IdSchema.nullable(),
    ids: orderedIds,
  }),
]);

/** Requested order of pinned projects or of pinned sessions in a single scope. */
export type ReorderPins = z.infer<typeof ReorderPinsSchema>;
