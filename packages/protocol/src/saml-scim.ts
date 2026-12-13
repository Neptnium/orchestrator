import { z } from 'zod';
import { IdSchema } from './common.js';
import { SsoAllowedDomainsSchema, SsoDisplayNameSchema, SsoProviderSlugSchema } from './sso.js';

/** Instance settings endpoint for SAML service providers. */
export const SAML_PROVIDERS_PATH = '/api/sso/saml';

/** Public SAML authentication endpoint prefix. */
export const SAML_AUTH_PATH = '/api/auth/saml';

/** Maximum size of imported IdP metadata. */
export const SAML_METADATA_LIMIT = 128 * 1024;

/** Settings to create a SAML connection from one IdP metadata document. */
export const SamlProviderInputSchema = z.strictObject({
  slug: SsoProviderSlugSchema,
  displayName: SsoDisplayNameSchema,
  organizationId: IdSchema.nullable(),
  allowedDomains: SsoAllowedDomainsSchema,
  emailAttribute: z.string().trim().min(1).max(256),
  metadata: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('url'), value: z.url().max(2048) }),
    z.object({ kind: z.literal('xml'), value: z.string().min(1).max(SAML_METADATA_LIMIT) }),
  ]),
});

/** Public configuration details, with IdP signing keys kept on the server. */
export const SamlProviderSchema = SamlProviderInputSchema.omit({ metadata: true }).extend({
  id: IdSchema,
  issuer: z.string(),
  audience: z.string(),
  callbackUrl: z.url(),
});

/** Public configuration details for one SAML connection. */
export type SamlProvider = z.infer<typeof SamlProviderSchema>;

/** Response of the SAML settings collection. */
export const SamlProvidersSchema = z.object({
  providers: z.array(SamlProviderSchema),
  origin: z.url(),
});

/** Settings for rotating metadata on an existing SAML connection. */
export const SamlMetadataUpdateSchema = SamlProviderInputSchema.pick({ metadata: true });

/** Organization roles assignable to provisioning groups. */
export const ScimGroupRoleSchema = z.enum(['viewer', 'member', 'admin']);

/** Explicit group name-to-role mappings for the organization's directory. */
export const ScimRoleMappingsSchema = z
  .array(z.object({ displayName: z.string().trim().min(1).max(256), role: ScimGroupRoleSchema }))
  .max(100)
  .refine(
    (mappings) => new Set(mappings.map(({ displayName }) => displayName)).size === mappings.length,
    'Each group name must appear only once',
  );

/** Settings visible to the owners of the organization. */
export const ScimSettingsSchema = z.object({
  enabled: z.boolean(),
  url: z.url(),
  roleMappings: ScimRoleMappingsSchema,
  allowedDomains: SsoAllowedDomainsSchema.default([]),
});

/** A successful issue/rotation response, the sole disclosure of the credential. */
export const ScimCredentialSchema = z.object({ token: z.string() });

/**
 * Builds the SCIM service path of an organization.
 * @param id - Organization id.
 * @returns The base path for a provisioning client.
 */
export function scimPath(id: string): string {
  return `/api/scim/v2/${id}`;
}

/**
 * Builds the browser settings endpoint for an organization's SCIM integration.
 * @param id - Organization id.
 * @returns The settings path.
 */
export function scimSettingsPath(id: string): string {
  return `/api/organizations/${id}/provisioning`;
}
