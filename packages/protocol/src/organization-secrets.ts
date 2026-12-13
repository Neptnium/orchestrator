import { z } from 'zod';
import { EnvValueSchema, EnvironmentVariableSchema, MAX_ENV_VARIABLES } from './environment.js';
import { organizationPath } from './organizations.js';

/** The external services that can supply an environment value. */
export const ExternalSecretProviderSchema = z.enum(['vault', 'aws']);

/** Which external service holds a value. */
export type ExternalSecretProvider = z.infer<typeof ExternalSecretProviderSchema>;

/** A location relative to the organization's namespace in an external service. */
export const ExternalSecretReferenceSchema = z
  .strictObject({
    provider: ExternalSecretProviderSchema,
    path: z
      .string()
      .min(1)
      .max(256)
      .refine(
        (path) =>
          path
            .split('/')
            .every((part) => /^[\w.@+=,-]+$/.test(part) && part !== '.' && part !== '..'),
        'Use a relative secret path with no empty, "." or ".." segments',
      ),
    key: z
      .string()
      .min(1)
      .max(256)
      .refine((key) => !key.includes('\0'))
      .optional(),
  })
  .refine((reference) => reference.provider !== 'vault' || reference.key !== undefined, {
    error: 'A Vault reference needs a key',
    path: ['key'],
  });

/** The reference kept in Postgres instead of an external value. */
export type ExternalSecretReference = z.infer<typeof ExternalSecretReferenceSchema>;

/** Write-only request for either a sealed value or an external reference. */
export const PutSecretVariableSchema = z.union([
  z.strictObject({ value: EnvValueSchema }),
  z.strictObject({ reference: ExternalSecretReferenceSchema }),
]);

/** Write-only request for a project or organization variable. */
export type PutSecretVariable = z.infer<typeof PutSecretVariableSchema>;

/** Names and status of shared variables, with no values or external locations. */
export const OrganizationSecretListSchema = z
  .array(EnvironmentVariableSchema)
  .max(MAX_ENV_VARIABLES);

/**
 * Builds the organization secrets route.
 *
 * @param organizationId - Organization UUID.
 * @param name - Variable name for a write, or undefined for the list.
 * @returns The organization secrets API path.
 * @throws ZodError when the organization id is invalid.
 */
export function organizationSecretsPath(organizationId: string, name?: string): string {
  const path = `${organizationPath(organizationId)}/secrets`;
  return name === undefined ? path : `${path}/${encodeURIComponent(name)}`;
}
