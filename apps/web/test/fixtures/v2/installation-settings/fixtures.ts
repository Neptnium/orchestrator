import {
  AGENTS_SETTINGS_PATH,
  type AgentsSettings,
  AgentsSettingsSchema,
  AgentsSettingsUpdateSchema,
  MODEL_ROUTING_SETTINGS_PATH,
  type ModelRoutingSettings,
  ModelRoutingSettingsSchema,
  SIGN_IN_SETTINGS_PATH,
  type SignInSettings,
  SignInSettingsSchema,
  SignInSettingsUpdateSchema,
} from '@app/protocol';
import type { FixtureContribution, MockApiOptions } from '../contracts.ts';
import { error, json } from '../responses.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Settings, Agents and models; {@link agentsSettings} by default. */
    agentsSettings?: AgentsSettings;
    /** Settings, Sign-in; {@link signInSettings} by default. */
    signInSettings?: SignInSettings;
    /** Instance model routing; every agent on the server default by default. */
    modelRouting?: ModelRoutingSettings;
    /** `failed`: the installation settings routes answer 500. */
    installationSettingsState?: 'failed';
  }
}

/**
 * An installation that imported its Anthropic address from the environment
 * and keeps the other settings at their default.
 */
export const agentsSettings: AgentsSettings = {
  gatewayOnly: { value: false, defaultValue: false, source: 'default' },
  anthropicBaseUrl: {
    value: 'https://llm-proxy.example.com/anthropic',
    defaultValue: 'https://api.anthropic.com',
    source: 'imported',
  },
  openaiBaseUrl: {
    value: 'https://api.openai.com',
    defaultValue: 'https://api.openai.com',
    source: 'default',
  },
};

/** An installation whose administrator set a week-long login. */
export const signInSettings: SignInSettings = {
  sessionHours: { value: 168, defaultValue: 720, source: 'user' },
};

/** Model routing with every agent on the server default. */
export const defaultModelRouting: ModelRoutingSettings = {
  anthropic: null,
  openai: null,
  allowedRegions: null,
};

function failed(options: Readonly<MockApiOptions>) {
  return options.installationSettingsState === 'failed'
    ? error(500, 'Internal Server Error', 'Internal server error')
    : null;
}

export default {
  samples: [
    { name: 'agents settings', schema: AgentsSettingsSchema, value: agentsSettings },
    { name: 'sign-in settings', schema: SignInSettingsSchema, value: signInSettings },
    { name: 'model routing', schema: ModelRoutingSettingsSchema, value: defaultModelRouting },
  ],
  routes: [
    {
      method: 'GET',
      path: MODEL_ROUTING_SETTINGS_PATH,
      respond: (_request, options) => json(200, options.modelRouting ?? defaultModelRouting),
    },
    {
      method: 'GET',
      path: AGENTS_SETTINGS_PATH,
      respond: (_request, options) =>
        failed(options) ?? json(200, options.agentsSettings ?? agentsSettings),
    },
    {
      method: 'PATCH',
      path: AGENTS_SETTINGS_PATH,
      respond: (request, options) => {
        const parsed = AgentsSettingsUpdateSchema.safeParse(request.body);
        if (!parsed.success) return error(400, 'Bad Request', parsed.error.message);
        const next: AgentsSettings = { ...(options.agentsSettings ?? agentsSettings) };
        for (const field of ['gatewayOnly', 'anthropicBaseUrl', 'openaiBaseUrl'] as const) {
          const value = parsed.data[field];
          if (value === undefined) continue;
          const current = next[field];
          next[field] = (
            value === null
              ? { ...current, value: current.defaultValue, source: 'default' }
              : { ...current, value, source: 'user' }
          ) as never;
        }
        return json(200, next);
      },
      update: (response) =>
        response.status === 200
          ? { agentsSettings: JSON.parse(response.body) as AgentsSettings }
          : {},
    },
    {
      method: 'GET',
      path: SIGN_IN_SETTINGS_PATH,
      respond: (_request, options) =>
        failed(options) ?? json(200, options.signInSettings ?? signInSettings),
    },
    {
      method: 'PATCH',
      path: SIGN_IN_SETTINGS_PATH,
      respond: (request, options) => {
        const parsed = SignInSettingsUpdateSchema.safeParse(request.body);
        if (!parsed.success) return error(400, 'Bad Request', parsed.error.message);
        const current = (options.signInSettings ?? signInSettings).sessionHours;
        const { sessionHours } = parsed.data;
        return json(200, {
          sessionHours:
            sessionHours === null
              ? { ...current, value: current.defaultValue, source: 'default' }
              : { ...current, value: sessionHours, source: 'user' },
        } satisfies SignInSettings);
      },
      update: (response) =>
        response.status === 200
          ? { signInSettings: JSON.parse(response.body) as SignInSettings }
          : {},
    },
  ],
} satisfies FixtureContribution;
