import { z } from 'zod';

/** Admin-only endpoint for instance model routing settings. */
export const MODEL_ROUTING_SETTINGS_PATH = '/api/settings/model-routing';

/**
 * Former browser page of the instance's model routing. The settings are on
 * Agents and models (`/settings/agents`); the web app redirects this address
 * there for old links.
 */
export const MODEL_ROUTING_SETTINGS_PAGE_PATH = '/settings/model-routing';

const region = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/, 'Use a lowercase region identifier');
const regions = z.array(region).max(64);
const modelId = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:@/-]*$/);
const modelMap = z
  .record(modelId, modelId)
  .refine((mapping) => Object.keys(mapping).length <= 128, 'Map at most 128 models');
const credentialAlias = z.string().regex(/^[A-Z][A-Z0-9_]{0,39}$/);

const httpsBaseUrl = z
  .string()
  .trim()
  .max(2048)
  .transform((value, ctx) => {
    const url = URL.parse(value);
    if (
      url?.protocol !== 'https:' ||
      url.username !== '' ||
      url.password !== '' ||
      value.includes('?') ||
      value.includes('#')
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Use an HTTPS URL without credentials, query or fragment',
      });
      return z.NEVER;
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  });

const directFields = {
  baseUrl: httpsBaseUrl,
  regions,
  credentialAlias: credentialAlias.optional(),
  modelMap,
};

const anthropic = z.strictObject({ provider: z.literal('anthropic'), ...directFields });
const openai = z.strictObject({ provider: z.literal('openai'), ...directFields });

const bedrock = z.strictObject({
  provider: z.literal('bedrock'),
  region: z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-\d+$/),
  roleArn: z
    .string()
    .regex(/^arn:aws(?:-[a-z]+)*:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/)
    .optional(),
  modelMap,
});

const vertex = z.strictObject({
  provider: z.literal('vertex'),
  project: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$|^\d{6,20}$/),
  region: z.string().regex(/^(?:[a-z]+(?:-[a-z]+)+\d+|global|us|eu)$/),
  credentialAlias: credentialAlias.optional(),
  modelMap,
});

const azure = z.strictObject({
  provider: z.literal('azure'),
  endpoint: httpsBaseUrl.refine(
    (value) => new URL(value).pathname === '/',
    'Use the resource origin',
  ),
  deployment: modelId,
  regions,
  credentialAlias: credentialAlias.optional(),
  modelMap,
});

/**
 * An atomic settings document. Null routes use defaults or inherit the instance route.
 * A null allowlist imposes no additional restriction, and an empty allowlist denies all routes.
 */
export const ModelRoutingSettingsSchema = z.strictObject({
  anthropic: z.discriminatedUnion('provider', [anthropic, bedrock, vertex]).nullable(),
  openai: z.discriminatedUnion('provider', [openai, azure]).nullable(),
  allowedRegions: regions.nullable(),
});

/** Settings stored per instance or organization and round-tripped by the admin API. */
export type ModelRoutingSettings = z.infer<typeof ModelRoutingSettingsSchema>;

/** A configured target for either of the gateway's client APIs. */
export type ModelUpstream = NonNullable<ModelRoutingSettings['anthropic' | 'openai']>;
