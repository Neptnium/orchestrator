import {
  SANDBOX_SETTINGS_ROUTE,
  SandboxSettingsUpdateSchema,
  type SandboxSettingsView,
  SandboxSettingsViewSchema,
} from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';
import { error, json } from '../responses.ts';
import {
  sandboxSettings,
  sandboxSettingsDefaults,
  sandboxSettingsReadOnly,
  sandboxSettingsWithPolicy,
} from './data.ts';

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
      name: 'sandbox settings, with policy refinements',
      schema: SandboxSettingsViewSchema,
      value: sandboxSettingsWithPolicy,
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
        // As the server does: settings saved, the disk cap kept in the policy,
        // and the policy's refinement of each setting the save folds cleared.
        const {
          diskBytes,
          fold = [],
          expected: _expected,
          removePolicyPidsLimit,
          ...settings
        } = update.data;
        const saved = (key: (typeof fold)[number]) => fold.includes(key) && key in settings;
        return json(200, {
          ...current,
          values: { ...current.values, ...settings },
          origins: {
            ...current.origins,
            ...Object.fromEntries(Object.keys(settings).map((key) => [key, 'user'])),
          },
          policy: {
            requireHardenedSandbox: saved('sandboxes.isolation')
              ? false
              : current.policy.requireHardenedSandbox,
            allowedImageRegistries: saved('sandboxes.imageRegistries')
              ? null
              : current.policy.allowedImageRegistries,
            allowDockerfileBuilds: saved('sandboxes.dockerfileBuilds')
              ? null
              : current.policy.allowDockerfileBuilds,
            pidsLimit:
              saved('sandboxes.pidsLimit') || removePolicyPidsLimit === true
                ? null
                : current.policy.pidsLimit,
            diskBytes: diskBytes === undefined ? current.policy.diskBytes : diskBytes,
          },
        });
      },
    },
  ],
} satisfies FixtureContribution;
