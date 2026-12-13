import { IdSchema, InvitationEmailSchema } from '@app/protocol';
import { z } from 'zod';

/** SCIM discovery, resource and operation schema URIs. */
export const SCIM_SCHEMA = {
  user: 'urn:ietf:params:scim:schemas:core:2.0:User',
  group: 'urn:ietf:params:scim:schemas:core:2.0:Group',
  list: 'urn:ietf:params:scim:api:messages:2.0:ListResponse',
  error: 'urn:ietf:params:scim:api:messages:2.0:Error',
  patch: 'urn:ietf:params:scim:api:messages:2.0:PatchOp',
  config: 'urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig',
} as const;

/** The SCIM JSON media type. */
export const SCIM_MEDIA_TYPE = 'application/scim+json';

/** A client-readable SCIM refusal. */
export class ScimError extends Error {
  constructor(
    readonly status: number,
    detail: string,
    readonly scimType?: string,
  ) {
    super(detail);
    this.name = 'ScimError';
  }
}

const field = z.string().trim().min(1).max(256);
const name = z.object({
  givenName: field.optional(),
  familyName: field.optional(),
  formatted: field.optional(),
});
const emails = z
  .array(z.object({ value: InvitationEmailSchema, primary: z.boolean().optional() }))
  .max(32);
const members = z
  .array(z.object({ value: IdSchema.transform((id) => id.toLowerCase()) }))
  .max(2000);

/** Request attributes accepted for a SCIM User. */
export const ScimUserSchema = z.object({
  userName: field,
  displayName: field.nullish(),
  externalId: field.nullish(),
  name: name.nullish(),
  emails: emails.optional(),
  active: z.boolean().default(true),
});

/** Request attributes accepted for a SCIM Group. */
export const ScimGroupSchema = z.object({
  displayName: field,
  externalId: field.nullish(),
  members: members.default([]),
});

const patchSchema = z.object({
  schemas: z.array(z.string()).refine((schemas) => schemas.includes(SCIM_SCHEMA.patch)),
  Operations: z
    .array(
      z.object({
        op: z
          .string()
          .toLowerCase()
          .pipe(z.enum(['add', 'replace', 'remove'])),
        path: z.string().max(512).optional(),
        value: z.unknown().optional(),
      }),
    )
    .min(1)
    .max(100),
});

/** A normalized write to a SCIM User. */
export type ScimUserInput = z.output<typeof ScimUserSchema> & { email: string };

/** A normalized write to a SCIM Group. */
export type ScimGroupInput = z.output<typeof ScimGroupSchema>;

/** Mutable User state used as the input of PATCH. */
export type ScimUserPatchBase = z.input<typeof ScimUserSchema>;

/** Mutable Group state used as the input of PATCH. */
export type ScimGroupPatchBase = z.input<typeof ScimGroupSchema>;

/**
 * Normalizes a provisioning request, with no request contents in validation errors.
 * @param schema - Resource or operation schema.
 * @param value - Untrusted request data.
 * @returns Parsed SCIM data.
 * @throws ScimError for invalid values.
 */
export function parseScim<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw new ScimError(400, 'Invalid SCIM request value', 'invalidValue');
  return result.data;
}

function object(value: unknown): Record<string, unknown> {
  return parseScim(z.record(z.string(), z.unknown()), value);
}

function resourceBody(value: unknown, uri: string) {
  const record = object(value);
  if (
    record['schemas'] !== undefined &&
    !parseScim(z.array(z.string()), record['schemas']).includes(uri)
  ) {
    throw new ScimError(400, 'Unexpected SCIM resource schema', 'invalidValue');
  }
  return record;
}

/**
 * Parses the user resource and selects the primary email, first email, or an email-shaped userName.
 * @param value - Resource body or patched resource.
 * @returns Validated account and directory attributes.
 * @throws ScimError if the resource has no unique primary email.
 */
export function scimUser(value: unknown): ScimUserInput {
  const user = parseScim(ScimUserSchema, resourceBody(value, SCIM_SCHEMA.user));
  const primary = user.emails?.filter((email) => email.primary) ?? [];
  if (primary.length > 1) throw new ScimError(400, 'Expected one primary email', 'invalidValue');
  const email =
    primary[0]?.value ?? user.emails?.[0]?.value ?? parseScim(InvitationEmailSchema, user.userName);
  return { ...user, email };
}

/**
 * Parses a group and its direct user members.
 * @param value - Resource body or patched resource.
 * @returns Validated group attributes.
 */
export function scimGroup(value: unknown): ScimGroupInput {
  return parseScim(ScimGroupSchema, resourceBody(value, SCIM_SCHEMA.group));
}

function patchFields(
  resource: Record<string, unknown>,
  fields: readonly string[],
  operation: z.output<typeof patchSchema>['Operations'][number],
  path: string,
  value: unknown,
): void {
  if (path === 'name.givenName' || path === 'name.familyName' || path === 'name.formatted') {
    if (!fields.includes('name')) throw new ScimError(400, 'Unsupported patch path', 'invalidPath');
    const key = path.slice('name.'.length);
    resource['name'] = {
      ...((resource['name'] ?? {}) as Record<string, unknown>),
      [key]: operation.op === 'remove' ? undefined : value,
    };
    return;
  }
  if (!fields.includes(path)) throw new ScimError(400, 'Unsupported patch path', 'invalidPath');
  if (operation.op !== 'remove') {
    resource[path] = value;
  } else if (
    ['displayName', 'externalId', 'name', 'emails'].includes(path) &&
    !(path === 'displayName' && fields.includes('members'))
  ) {
    resource[path] = undefined;
  } else {
    throw new ScimError(400, 'Required attribute cannot be removed', 'mutability');
  }
}

/**
 * Applies ordered PATCH operations to a User or Group.
 * @param input - SCIM patch document.
 * @param base - Current resource's writable attributes.
 * @param kind - Resource type.
 * @returns Patched attributes for resource validation.
 * @throws ScimError if a patch path or operation cannot be applied.
 */
export function scimPatch(
  input: unknown,
  base: ScimUserPatchBase | ScimGroupPatchBase,
  kind: 'user' | 'group',
): Record<string, unknown> {
  const patch = parseScim(patchSchema, input);
  const fields =
    kind === 'user'
      ? ['userName', 'displayName', 'externalId', 'name', 'emails', 'active']
      : ['displayName', 'externalId', 'members'];
  const resource: Record<string, unknown> = { ...base };
  const names = [...fields, 'name.givenName', 'name.familyName', 'name.formatted'];
  const apply = (operation: (typeof patch.Operations)[number], path: string, value: unknown) => {
    const field = names.find((candidate) => candidate.toLowerCase() === path.toLowerCase()) ?? path;
    if (kind === 'group') {
      const match = /^members\[value eq "([^"]+)"\]$/i.exec(path);
      if (field === 'members' || match !== null) {
        const previous = parseScim(members, resource['members']);
        if (match !== null) {
          if (operation.op !== 'remove')
            throw new ScimError(400, 'Unsupported membership operation', 'invalidPath');
          const id = parseScim(IdSchema, match[1]).toLowerCase();
          resource['members'] = previous.filter((member) => member.value !== id);
        } else if (operation.op === 'remove') {
          const removed = value === undefined ? previous : parseScim(members, value);
          const ids = new Set(removed.map((member) => member.value));
          resource['members'] = previous.filter((member) => !ids.has(member.value));
        } else {
          const incoming = parseScim(members, value);
          const changed = operation.op === 'add' ? [...previous, ...incoming] : incoming;
          resource['members'] = [
            ...new Map(changed.map((member) => [member.value, member])).values(),
          ];
        }
        return;
      }
    }
    patchFields(resource, fields, operation, field, value);
  };
  for (const operation of patch.Operations) {
    if (operation.path === undefined) {
      if (operation.op === 'remove') throw new ScimError(400, 'Remove requires a path', 'noTarget');
      for (const [path, value] of Object.entries(object(operation.value)))
        apply(operation, path, value);
    } else {
      apply(operation, operation.path, operation.value);
    }
  }
  return resource;
}

/** Parsed SCIM collection pagination and supported equality filter. */
export interface ScimListInput {
  startIndex: number;
  count: number;
  filter?: { field: string; value: string };
}

/**
 * Validates collection pagination and the equality filters used by directory clients.
 * @param query - HTTP query as parsed by Express.
 * @param fields - Supported filter attributes.
 * @returns Page bounds and an optional filter.
 * @throws ScimError for invalid pagination or unsupported filters.
 */
export function scimListInput(query: Record<string, unknown>, fields: string[]): ScimListInput {
  const integer = (value: unknown, fallback: number, max: number) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^\d{1,10}$/.test(value)) {
      throw new ScimError(400, 'Invalid pagination value', 'invalidValue');
    }
    return Math.min(Number(value), max);
  };
  const page = {
    startIndex: Math.max(1, integer(query['startIndex'], 1, 2_147_483_647)),
    count: integer(query['count'], 100, 200),
  };
  if (query['filter'] === undefined) return page;
  const match =
    typeof query['filter'] === 'string'
      ? /^([a-z.]+)\s+eq\s+("(?:[^"\\]|\\.)*")$/i.exec(query['filter'])
      : null;
  const field = fields.find((candidate) => candidate.toLowerCase() === match?.[1]?.toLowerCase());
  if (!field || !match?.[2]) throw new ScimError(400, 'Unsupported SCIM filter', 'invalidFilter');
  try {
    const value = parseScim(
      field === 'id'
        ? IdSchema
        : field === 'emails.value'
          ? InvitationEmailSchema
          : z.string().max(320),
      JSON.parse(match[2]) as unknown,
    );
    return { ...page, filter: { field, value } };
  } catch {
    throw new ScimError(400, 'Invalid SCIM filter value', 'invalidFilter');
  }
}
