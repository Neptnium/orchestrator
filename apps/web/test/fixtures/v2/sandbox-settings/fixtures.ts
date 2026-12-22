import {
  SANDBOX_SETTINGS_ROUTE,
  SandboxSettingsUpdateSchema,
  type SandboxSettingsView,
  SandboxSettingsViewSchema,
} from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';
import { error, json } from '../responses.ts';
import { sandboxSettings, sandboxSettingsDefaults, sandboxSettingsReadOnly } from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** The sandbox settings the server answers, or `error` when the read fails. */
    sandboxSettings?: SandboxSettingsView | 'error';
  }
}

export default {
  samples: [
    { name: 'sandbox settings', schema: SandboxSettingsViewSchema, value: sandboxSettings },
    {
      name: 'sandbox settings, read only',
      schema: SandboxSettingsViewSchema,
      value: sandboxSettingsReadOnly,
    },
    {
      name: 'sandbox settings, defaults',
      schema: SandboxSettingsViewSchema,
      value: sandboxSettingsDefaults,
    },
  ],
  routes: [
    {
      method: 'GET',
      path: SANDBOX_SETTINGS_ROUTE,
      respond: (_request, options) =>
        options.sandboxSettings === 'error'
          ? error(500, 'Internal Server Error', 'Service temporarily unavailable')
          : json(200, options.sandboxSettings ?? sandboxSettings),
    },
    {
      method: 'PUT',
      path: SANDBOX_SETTINGS_ROUTE,
      respond: (request, options) => {
        const current =
          options.sandboxSettings === 'error' || options.sandboxSettings === undefined
            ? sandboxSettings
            : options.sandboxSettings;
        const update = SandboxSettingsUpdateSchema.safeParse(request.body);
        if (!update.success) return error(400, 'Bad Request', update.error.message);
        return json(200, {
          ...current,
          values: { ...current.values, ...update.data },
          origins: {
            ...current.origins,
            ...Object.fromEntries(Object.keys(update.data).map((key) => [key, 'user'])),
          },
        });
      },
    },
  ],
} satisfies FixtureContribution;
