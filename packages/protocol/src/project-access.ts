import { z } from 'zod';
import { hasDefinedField, IdSchema, TimestampSchema } from './common.js';

/** Whether all organization members or selected members can access a project. */
export const ProjectVisibilitySchema = z.enum(['public', 'private']);

/** Visibility of a project within its organization. */
export type ProjectVisibility = z.infer<typeof ProjectVisibilitySchema>;

/** A selected member's project grant and its provenance. */
export const ProjectMemberSchema = z.object({
  userId: IdSchema,
  addedBy: IdSchema.nullable(),
  addedAt: TimestampSchema,
});

/** Response of the project Access endpoints. */
export const ProjectAccessSchema = z.object({
  visibility: ProjectVisibilitySchema,
  creatorId: IdSchema,
  canManage: z.boolean(),
  members: z.array(ProjectMemberSchema),
});

/** Visibility, selected members and the caller's access-management permission. */
export type ProjectAccess = z.infer<typeof ProjectAccessSchema>;

/** Changes visibility, replaces the selected members, or does both atomically. */
export const UpdateProjectAccessSchema = z
  .strictObject({
    visibility: ProjectVisibilitySchema.optional(),
    memberIds: z
      .array(IdSchema.transform((id) => id.toLowerCase()))
      .refine((ids) => new Set(ids).size === ids.length, 'Choose distinct members')
      .optional(),
  })
  .refine(hasDefinedField, 'Nothing to update');

/** Body of PATCH /api/projects/:id/access. */
export type UpdateProjectAccess = z.infer<typeof UpdateProjectAccessSchema>;
