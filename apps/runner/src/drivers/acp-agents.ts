import { join } from 'node:path';
import { z } from 'zod';
import {
  MAX_PLAN_ENTRIES,
  modelProvider,
  PlanEntrySchema,
  STARTER_AGENT_MODELS,
} from '@app/protocol';
import { FatalDriverError, type DriverSessionContext } from './agent-driver.js';
import type { AcpDriverConfig } from './acp-driver.js';

/** Gemini CLI's ACP launch, API key authentication and approval mode. */
export const geminiAcp: AcpDriverConfig = {
  id: 'gemini-cli',
  command: ['gemini', '--acp', '--approval-mode', 'default'],
  authMethod: 'gemini-api-key',
  permissionMode: 'default',
  environment(ctx, stateDir) {
    if (ctx.credential?.GEMINI_API_KEY === undefined || ctx.modelGateway !== undefined) {
      throw new FatalDriverError(
        'Gemini CLI needs a Gemini API key',
        'agent_credential_unavailable',
      );
    }
    return {
      GEMINI_CLI_HOME: stateDir,
      GEMINI_TELEMETRY_ENABLED: 'false',
      // Use the Gemini developer API even in a workspace with Google configuration.
      GOOGLE_API_KEY: '',
      GOOGLE_GEMINI_BASE_URL: '',
      GOOGLE_GENAI_USE_VERTEXAI: 'false',
      GOOGLE_GENAI_USE_GCA: 'false',
    };
  },
};

function gatewayOf(ctx: DriverSessionContext) {
  if (ctx.modelGateway === undefined) {
    throw new FatalDriverError(
      'OpenCode needs a model gateway grant',
      'agent_credential_unavailable',
    );
  }
  return ctx.modelGateway;
}

function defaultOpenCodeModel(ctx: DriverSessionContext): string {
  const api = gatewayOf(ctx).api;
  const model = STARTER_AGENT_MODELS.opencode?.find(({ id }) => modelProvider(id) === api)?.id;
  if (model === undefined) throw new Error('No default model for the OpenCode provider');
  return model;
}

const OpenCodeTodos = z.object({
  metadata: z.object({ todos: z.array(z.unknown()) }),
});

/** OpenCode's ACP launch, restricted to the session's gateway provider. */
export const openCodeAcp: AcpDriverConfig = {
  id: 'opencode',
  command: ['opencode', 'acp'],
  defaultModel: defaultOpenCodeModel,
  acceptsModel: (ctx, model) => modelProvider(model) === gatewayOf(ctx).api,
  planFromTool(update) {
    if (update.status !== 'completed') return undefined;
    return OpenCodeTodos.safeParse(update.rawOutput)
      .data?.metadata.todos.slice(0, MAX_PLAN_ENTRIES)
      .flatMap((todo) => {
        const parsed = PlanEntrySchema.safeParse(todo);
        return parsed.success ? [parsed.data] : [];
      });
  },
  environment(ctx, stateDir) {
    const { api, baseUrl } = gatewayOf(ctx);
    const model = defaultOpenCodeModel(ctx);
    return {
      XDG_DATA_HOME: join(stateDir, 'data'),
      XDG_STATE_HOME: join(stateDir, 'state'),
      XDG_CONFIG_HOME: join(stateDir, 'config'),
      XDG_CACHE_HOME: join(stateDir, 'cache'),
      OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
      OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
      OPENCODE_DISABLE_MODELS_FETCH: 'true',
      OPENCODE_PERMISSION: '{"*":"ask"}',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        autoupdate: false,
        enabled_providers: [api],
        model,
        small_model: model,
        provider: {
          [api]: { options: { baseURL: api === 'anthropic' ? baseUrl + '/v1' : baseUrl } },
        },
      }),
      ...(api === 'anthropic' && { ANTHROPIC_API_KEY: ctx.credential?.ANTHROPIC_AUTH_TOKEN ?? '' }),
    };
  },
};
