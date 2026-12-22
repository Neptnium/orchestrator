import { z } from 'zod';
import {
  INSTALLATION_SETTING_SOURCES,
  INSTALLATION_SETTINGS,
  type InstallationSettingKey,
  type InstallationSettingValue,
} from './installation-settings.js';

/** Admin endpoint of the "Agents and models" settings: model access and provider addresses. */
export const AGENTS_SETTINGS_PATH = '/api/settings/agents';

/** Browser page of the "Agents and models" settings. */
export const AGENTS_SETTINGS_PAGE_PATH = '/settings/agents';

/**
 * Where the value of an installation setting shown on a settings page comes
 * from: `default` when nothing is stored, else the source of its row.
 */
export const INSTALLATION_SETTING_FIELD_SOURCES = [
  'default',
  ...INSTALLATION_SETTING_SOURCES,
] as const;

/** One of {@link INSTALLATION_SETTING_FIELD_SOURCES}. */
export type InstallationSettingFieldSource = (typeof INSTALLATION_SETTING_FIELD_SOURCES)[number];

/**
 * Builds the schema of one installation setting as a settings page reads it.
 *
 * @remarks
 * The page needs the default next to the value, and where the value comes
 * from, to show what a reset gives back (the inherited-value line).
 * @param key - The setting.
 * @returns The schema of `{ value, defaultValue, source }`.
 */
export function installationSettingFieldSchema<Key extends InstallationSettingKey>(key: Key) {
  const schema = INSTALLATION_SETTINGS[key].schema as z.ZodType<InstallationSettingValue<Key>>;
  return z.object({
    value: schema,
    defaultValue: schema,
    source: z.enum(INSTALLATION_SETTING_FIELD_SOURCES),
  });
}

/** One installation setting as a settings page reads it (see {@link installationSettingFieldSchema}). */
export interface InstallationSettingField<Value> {
  /** The value in effect. */
  value: Value;
  /** The value a reset gives back. */
  defaultValue: Value;
  /** Where {@link InstallationSettingField.value} comes from. */
  source: InstallationSettingFieldSource;
}

/** The "Agents and models" settings as `GET /api/settings/agents` returns them. */
export const AgentsSettingsSchema = z.object({
  /** Whether real agents must reach their model through the model gateway. */
  gatewayOnly: installationSettingFieldSchema('agents.gatewayOnly'),
  /** Where the gateway relays Anthropic requests (the direct provider). */
  anthropicBaseUrl: installationSettingFieldSchema('agents.anthropicBaseUrl'),
  /** Where the gateway relays OpenAI requests (the direct provider). */
  openaiBaseUrl: installationSettingFieldSchema('agents.openaiBaseUrl'),
});

/** Parsed {@link AgentsSettingsSchema}. */
export type AgentsSettings = z.infer<typeof AgentsSettingsSchema>;

/**
 * A provider address as an administrator types it: trimmed, at most 2048
 * characters, an http(s) URL without credentials, query or fragment. The
 * trailing slashes are removed, as the server's configuration removed them
 * from `ORCH_MODEL_GATEWAY_*_URL`.
 */
export const ProviderBaseUrlInputSchema = z
  .string()
  .trim()
  .max(2048)
  .transform((value, ctx) => {
    const url = URL.parse(value);
    if (
      url === null ||
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Enter an http(s) address without credentials, query or fragment',
      });
      return z.NEVER;
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  });

/**
 * The body of `PATCH /api/settings/agents`: the settings to change. `null`
 * puts a setting back to its default. At least one setting is given.
 */
export const AgentsSettingsUpdateSchema = z
  .strictObject({
    gatewayOnly: z.boolean().nullable().optional(),
    anthropicBaseUrl: ProviderBaseUrlInputSchema.nullable().optional(),
    openaiBaseUrl: ProviderBaseUrlInputSchema.nullable().optional(),
  })
  .refine(
    (update) =>
      update.gatewayOnly !== undefined ||
      update.anthropicBaseUrl !== undefined ||
      update.openaiBaseUrl !== undefined,
    { error: 'Change at least one setting' },
  );

/** Parsed {@link AgentsSettingsUpdateSchema}. */
export type AgentsSettingsUpdate = z.infer<typeof AgentsSettingsUpdateSchema>;
