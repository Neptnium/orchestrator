import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common.js';
import { AUTHORIZATION_ACTIONS, ROUTE_ACCESS } from './organizations.js';

/** Typed personal access token scopes, including permissions for account-owned resources. */
export const PersonalTokenScopeSchema = z.enum([
  ...AUTHORIZATION_ACTIONS,
  'account.read',
  'account.attachments.manage',
  'account.notifications.manage',
  'account.automations.preview',
]);

/** One permission delegated to a personal access token. */
export type PersonalTokenScope = z.infer<typeof PersonalTokenScopeSchema>;

const personalScopes: Partial<Record<string, PersonalTokenScope>> = {
  'GET /api/auth/me': 'account.read',
  'GET /api/drivers': 'account.read',
  'GET /api/usage': 'account.read',
  'GET /api/notifications': 'account.read',
  'GET /api/notifications/stream': 'account.read',
  'POST /api/notifications/read': 'account.notifications.manage',
  'DELETE /api/notifications': 'account.notifications.manage',
  'POST /api/attachments': 'account.attachments.manage',
  'DELETE /api/attachments/:id': 'account.attachments.manage',
  'POST /api/automations/preview': 'account.automations.preview',
};

const routeScopes = new Map<string, PersonalTokenScope>(
  ROUTE_ACCESS.flatMap(({ status, method, path, action, callback }) => {
    const key = `${method} ${path}`;
    const scope =
      path === '/api/organizations/:id/agent-accounts/options'
        ? 'account.read'
        : (action ?? personalScopes[key]);
    const supported =
      status === 'existing' ||
      key === 'GET /api/organizations/:id/agent-accounts/options' ||
      key === 'PUT /api/sessions/:id/agent-account';
    return supported &&
      !callback &&
      scope !== undefined &&
      path !== '/api/sessions/:id/browser/stream'
      ? [[key, scope]]
      : [];
  }),
);

/** Scopes available to new tokens, derived from the Bearer-enabled HTTP routes. */
export const PERSONAL_TOKEN_SCOPES: readonly PersonalTokenScope[] = [
  ...new Set(routeScopes.values()),
];

/**
 * Looks up the Bearer scope for a registered HTTP route.
 * @param method - The HTTP method.
 * @param path - The route template, including its leading slash.
 * @returns The scope, or undefined for a route that requires another credential.
 */
export function personalTokenRouteScope(
  method: string,
  path: string,
): PersonalTokenScope | undefined {
  return routeScopes.get(`${method === 'HEAD' ? 'GET' : method} ${path}`);
}

/** Longest supported lifetime of a new personal access token, in 24-hour days. */
export const MAX_PERSONAL_TOKEN_EXPIRY_DAYS = 365;

const personalTokenFields = z.strictObject({
  name: z.string().trim().min(1).max(100),
  scopes: z
    .array(PersonalTokenScopeSchema)
    .min(1)
    .refine(
      (scopes) =>
        new Set(scopes).size === scopes.length &&
        scopes.every((scope) => PERSONAL_TOKEN_SCOPES.includes(scope)),
      'Choose distinct scopes supported by the HTTP API',
    ),
});

/** Input with either an absolute expiry or a lifetime measured by the server. */
export const CreatePersonalTokenSchema = z.union([
  personalTokenFields.extend({ expiresAt: TimestampSchema }),
  personalTokenFields.extend({
    expiresInDays: z.number().int().min(1).max(MAX_PERSONAL_TOKEN_EXPIRY_DAYS),
  }),
]);

/** Input for creating a personal access token. */
export type CreatePersonalToken = z.infer<typeof CreatePersonalTokenSchema>;

/** Safe metadata returned when listing a user's tokens. */
export const PersonalTokenSchema = z.object({
  id: IdSchema,
  name: z.string(),
  scopes: z.array(PersonalTokenScopeSchema),
  createdAt: TimestampSchema,
  expiresAt: TimestampSchema,
  lastUsedAt: TimestampSchema.nullable(),
});

/** Response containing all of the current user's tokens. */
export const PersonalTokenListSchema = z.array(PersonalTokenSchema);

/** Safe metadata returned when listing a user's tokens. */
export type PersonalToken = z.infer<typeof PersonalTokenSchema>;

/** Response containing a newly created token. */
export const CreatedPersonalTokenSchema = PersonalTokenSchema.extend({ token: z.string() });

/** A created token and the one response containing its plaintext. */
export type CreatedPersonalToken = z.infer<typeof CreatedPersonalTokenSchema>;

/** Prefix for personal access tokens, distinct from runner and login credentials. */
export const PERSONAL_TOKEN_PREFIX = 'orch_pat_';

/** User settings page for personal access tokens. */
export const PERSONAL_TOKENS_SETTINGS_PAGE_PATH = '/settings/tokens';
