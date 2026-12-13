import { z } from 'zod';
import { EnvVarNameSchema } from './environment-names.js';
import { RunnerEnvironmentResponseSchema } from './environment.js';

/** Most MCP servers held by a project. */
export const MAX_PROJECT_MCP_SERVERS = 16;

/** Maximum length of the serialized MCP settings, before UTF-8 encoding. */
export const MAX_PROJECT_MCP_CONFIG_LENGTH = 32 * 1024;

const serverName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, 'Use 1–64 letters, digits, hyphens or underscores');
const literal = z
  .string()
  .max(2048)
  .refine((value) => !value.includes('\0') && !value.includes('${'), 'Use literal text');
const headerName = z
  .string()
  .trim()
  .max(128)
  .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, 'Use a valid HTTP header name')
  .refine(
    (name) =>
      !/^(?:connection|content-length|expect|host|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade)$/i.test(
        name,
      ),
    'This header is managed by the HTTP client',
  );
const url = literal.refine((value) => {
  const authority = /^https?:\/\/([^/?#\\]+)/i.exec(value)?.[1];
  return (
    authority !== undefined &&
    !authority.includes('@') &&
    !/[\s?#\\]/.test(value) &&
    URL.parse(value) !== null
  );
}, 'Use an HTTP(S) URL without credentials, a query or a fragment');

const env = z
  .array(z.strictObject({ name: EnvVarNameSchema, from: EnvVarNameSchema }))
  .max(24)
  .refine(
    (entries) => new Set(entries.map(({ name }) => name)).size === entries.length,
    'Duplicate variable',
  )
  .default([]);
const headers = z
  .array(z.strictObject({ name: headerName, from: EnvVarNameSchema }))
  .max(24)
  .refine(
    (entries) => new Set(entries.map(({ name }) => name.toLowerCase())).size === entries.length,
    'Duplicate header',
  )
  .default([]);

/**
 * Schema of a project MCP server. Environment and header values reference
 * project environment variable names. Command and arguments are literal.
 */
export const ProjectMcpServerSchema = z.discriminatedUnion('type', [
  z.strictObject({
    name: serverName,
    type: z.literal('stdio'),
    command: literal.refine((value) => value.trim() !== '', 'Enter an executable'),
    args: z.array(literal).max(32).default([]),
    env,
  }),
  z.strictObject({
    name: serverName,
    type: z.literal(['http', 'sse']),
    url,
    headers,
  }),
]);

/** A project MCP server declaration, containing references only. */
export type ProjectMcpServer = z.infer<typeof ProjectMcpServerSchema>;

/** Schema of a project's MCP server list, with unique names. */
export const ProjectMcpServersSchema = z
  .array(ProjectMcpServerSchema)
  .max(MAX_PROJECT_MCP_SERVERS)
  .refine(
    (servers) => new Set(servers.map(({ name }) => name.toLowerCase())).size === servers.length,
    'Duplicate MCP server name',
  )
  .refine(
    (servers) => JSON.stringify(servers).length <= MAX_PROJECT_MCP_CONFIG_LENGTH,
    'MCP configuration is too large',
  );

/** Environment route response for runners that request MCP declarations. */
export const RunnerProjectEnvironmentResponseSchema = RunnerEnvironmentResponseSchema.extend({
  mcpServers: ProjectMcpServersSchema.optional(),
});

/** Project environment and optional MCP declarations delivered to a runner. */
export type RunnerProjectEnvironmentResponse = z.infer<
  typeof RunnerProjectEnvironmentResponseSchema
>;
