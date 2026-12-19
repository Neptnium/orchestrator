import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common.js';

/** Identifies a grant on a project or a session. */
export const TeamResourceSchema = z.object({
  kind: z.enum(['project', 'session']),
  resourceId: IdSchema,
});

/** Identifies a resource that can be shared with a team. */
export type TeamResource = z.infer<typeof TeamResourceSchema>;

/** Team identity shared in resource pickers. */
export const TeamIdentitySchema = z.object({ id: IdSchema, name: z.string() });

/** Team identity shared in resource pickers. */
export type TeamIdentity = z.infer<typeof TeamIdentitySchema>;

/** The display name for a new or renamed team. */
export const TeamNameInputSchema = z.object({ name: z.string().trim().min(1).max(120) });

/** Member of a team in the organization directory. */
export const TeamMemberSchema = z.object({
  id: IdSchema,
  name: z.string(),
  addedAt: TimestampSchema,
});

/** Team member from the organization directory. */
export type TeamMember = z.infer<typeof TeamMemberSchema>;

/** A resource in the team's list of grants. */
export const TeamGrantSchema = TeamResourceSchema.extend({
  name: z.string(),
  access: z.enum(['member', 'watch', 'write']),
});

/** A resource in the team's list of grants. */
export type TeamGrant = z.infer<typeof TeamGrantSchema>;

/** A named team and its memberships and visible grants. */
export const TeamSchema = TeamIdentitySchema.extend({
  members: z.array(TeamMemberSchema),
  grants: z.array(TeamGrantSchema),
});

/** A named team and its memberships and visible grants. */
export type Team = z.infer<typeof TeamSchema>;

/** The caller's teams and ability to manage the organization directory. */
export const TeamListSchema = z.object({ canManage: z.boolean(), teams: z.array(TeamSchema) });

/** The caller's teams and ability to manage the organization directory. */
export type TeamList = z.infer<typeof TeamListSchema>;

/** A team as displayed in a project's access tab or a session's People section. */
export const ResourceTeamGrantSchema = TeamIdentitySchema.extend({
  access: TeamGrantSchema.shape.access,
});

/** A team as displayed in a project's access tab or a session's People section. */
export type ResourceTeamGrant = z.infer<typeof ResourceTeamGrantSchema>;

/** Team sharing on a resource, including the teams that currently grant the viewer access. */
export const ResourceTeamsSchema = z.object({
  grants: z.array(ResourceTeamGrantSchema),
  candidates: z.array(TeamIdentitySchema),
  via: z.array(ResourceTeamGrantSchema),
  canManage: z.boolean(),
});

/** Team sharing on a resource. */
export type ResourceTeams = z.infer<typeof ResourceTeamsSchema>;

/** Write to the given resource as a team, or share a session for watching. */
export const ShareWithTeamSchema = z.object({
  teamId: IdSchema,
  access: z.enum(['watch', 'write']).optional(),
});

/** Selects a team change for a read-only impact preview. */
export const TeamRemovalSchema = z.discriminatedUnion('change', [
  z.object({ change: z.literal('team') }),
  z.object({ change: z.literal('member'), userId: IdSchema }),
  TeamResourceSchema.extend({ change: z.literal('grant') }),
]);

/** The removal being previewed. */
export type TeamRemoval = z.infer<typeof TeamRemovalSchema>;

const access = z.enum(['watch', 'write']);

/** Differences in effective resource access after the proposed removal. */
export const TeamImpactSchema = z.object({
  people: z.array(
    z.object({
      id: IdSchema,
      name: z.string(),
      resources: z.array(
        TeamResourceSchema.extend({
          name: z.string(),
          before: access,
          after: access.nullable(),
        }),
      ),
    }),
  ),
});

/** Differences in effective resource access after the proposed removal. */
export type TeamImpact = z.infer<typeof TeamImpactSchema>;
