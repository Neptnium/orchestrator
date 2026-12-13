import { z } from 'zod';

const REGISTRY =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?::[0-9]{1,5})?$/;
const COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const IMAGE_REFERENCE = new RegExp(
  `^(?:[a-z0-9.-]+(?::[0-9]{1,5})?/)?${COMPONENT}(?:/${COMPONENT})*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|@sha256:[a-f0-9]{64})?$`,
);

/** Registry host, optionally with a port, as used in the installation allowlist. */
export const SandboxRegistrySchema = z.string().max(253).regex(REGISTRY, 'Invalid registry host');

/**
 * Extracts the registry of a validated Docker image reference.
 * @param image - Image reference, with optional registry, tag or digest.
 * @returns The registry host. Unqualified images use Docker Hub.
 */
export function sandboxImageRegistry(image: string): string {
  const slash = image.indexOf('/');
  if (slash < 0) return 'docker.io';
  const first = image.slice(0, slash);
  if (first === 'index.docker.io') return 'docker.io';
  return first === 'localhost' || first.includes('.') || first.includes(':') ? first : 'docker.io';
}

/** Docker repository reference, optionally tagged or pinned to a SHA-256 digest. */
export const SandboxImageReferenceSchema = z
  .string()
  .min(1)
  .max(384)
  .regex(IMAGE_REFERENCE, 'Enter a Docker image reference')
  .refine((image) => SandboxRegistrySchema.safeParse(sandboxImageRegistry(image)).success, {
    error: 'Invalid registry host',
  });

/** Relative path of a regular Dockerfile tracked in the repository. */
export const SandboxDockerfilePathSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/, 'Enter a repository-relative path')
  .refine(
    (path) => path.split('/').every((part) => part !== '.' && part !== '..' && part !== '.git'),
    'Use a path inside the repository',
  );

/** Source of a project's custom sandbox image. Use null to select the server default. */
export const ProjectSandboxImageSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('image'), reference: SandboxImageReferenceSchema }),
  z.strictObject({ kind: z.literal('dockerfile'), path: SandboxDockerfilePathSchema }),
]);

/** Custom sandbox image selection stored with the project. */
export type ProjectSandboxImage = z.infer<typeof ProjectSandboxImageSchema>;

/** Write-only registry login scoped to one project and one registry. */
export const SandboxRegistryCredentialSchema = z.strictObject({
  username: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\p{Cc}]+$/u),
  password: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^[^\p{Cc}]+$/u),
});

/** Docker registry login. A token can be supplied as the password. */
export type SandboxRegistryCredential = z.infer<typeof SandboxRegistryCredentialSchema>;

/** Safe status of a project's registry login. */
export const SandboxRegistryStatusSchema = z.object({ configured: z.boolean() });

/** Maximum characters retained from a custom sandbox build. */
export const MAX_SANDBOX_BUILD_LOG_LENGTH = 16_384;

/** Result of the server's image build, shown in the session's information panel. */
export const SandboxBuildLogSchema = z.object({
  status: z.enum(['built', 'cached', 'failed']),
  output: z.string().max(MAX_SANDBOX_BUILD_LOG_LENGTH),
  truncated: z.boolean(),
});

/** A bounded Docker build log. */
export type SandboxBuildLog = z.infer<typeof SandboxBuildLogSchema>;
