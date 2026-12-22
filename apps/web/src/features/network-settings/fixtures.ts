import {
  NETWORK_SETTINGS_PATH,
  type NetworkSettings,
  NetworkSettingsSchema,
  UpdateNetworkSettingsSchema,
} from '@app/protocol';
import type { FixtureContribution, MockApiOptions } from '../../../test/fixtures/v2/contracts';
import { error, json } from '../../../test/fixtures/v2/responses';
import { FIXTURE_NOW } from '../../../test/fixtures/v2/shared/ids';

declare module '../../../test/fixtures/v2/contracts' {
  interface MockApiOptions {
    /** The network settings the page reads; {@link networkSettingsImported} by default. */
    networkSettings?: NetworkSettings;
    /** `error`: the read fails (500). */
    networkState?: 'error';
  }
}

/** The server's built-in list (`DEFAULT_EGRESS_ALLOWLIST`), as the route sends it. */
export const BUILT_IN_HOSTS = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'nodejs.org',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'index.crates.io',
  'static.crates.io',
  'proxy.golang.org',
  'sum.golang.org',
  'rubygems.org',
  'repo.maven.apache.org',
  'repo1.maven.org',
  'deb.debian.org',
  'security.debian.org',
  'snapshot.debian.org',
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'gitlab.com',
  'api.anthropic.com',
  'api.openai.com',
  'auth.openai.com',
  'chatgpt.com',
];

/** An existing installation after the import: the built-in list and two rules of its own. */
export const networkSettingsImported: NetworkSettings = NetworkSettingsSchema.parse({
  egressMode: 'restricted',
  allowedHosts: {
    builtIn: true,
    rules: ['pkgs.internal.example.com:8443', '*.cdn.example.com'],
  },
  builtInHosts: BUILT_IN_HOSTS,
  source: 'imported',
  updatedAt: FIXTURE_NOW,
  legacyVariable: 'ORCH_EGRESS_ALLOWLIST',
});

/** An open-mode server whose import has not run: the variable still decides. */
export const networkSettingsFromEnvironment: NetworkSettings = NetworkSettingsSchema.parse({
  ...networkSettingsImported,
  egressMode: 'open',
  allowedHosts: { builtIn: false, rules: ['mirror.internal.example.com'] },
  source: 'environment',
  updatedAt: null,
});

/** A server that never set anything: the built-in list alone. */
export const networkSettingsDefault: NetworkSettings = NetworkSettingsSchema.parse({
  ...networkSettingsImported,
  allowedHosts: { builtIn: true, rules: [] },
  source: 'default',
  updatedAt: null,
});

/** A long list, for the long-content state. */
export const networkSettingsLong: NetworkSettings = NetworkSettingsSchema.parse({
  ...networkSettingsImported,
  allowedHosts: {
    builtIn: false,
    rules: Array.from(
      { length: 40 },
      (_, index) => `mirror-${String(index + 1).padStart(2, '0')}.packages.internal.example.com`,
    ),
  },
  source: 'user',
});

/**
 * The settings a scenario serves.
 *
 * @param options - Mock state.
 * @returns The settings.
 */
function current(options: Readonly<MockApiOptions>): NetworkSettings {
  return options.networkSettings ?? networkSettingsImported;
}

export default {
  samples: [
    {
      name: 'network settings, imported',
      schema: NetworkSettingsSchema,
      value: networkSettingsImported,
    },
    {
      name: 'network settings, from the environment',
      schema: NetworkSettingsSchema,
      value: networkSettingsFromEnvironment,
    },
    {
      name: 'network settings, default',
      schema: NetworkSettingsSchema,
      value: networkSettingsDefault,
    },
    { name: 'network settings, long', schema: NetworkSettingsSchema, value: networkSettingsLong },
  ],
  routes: [
    {
      method: 'GET',
      path: NETWORK_SETTINGS_PATH,
      respond: (_request, options) =>
        options.networkState === 'error'
          ? error(500, 'Internal Server Error', 'The settings could not be read')
          : json(200, current(options)),
    },
    {
      method: 'PUT',
      path: NETWORK_SETTINGS_PATH,
      respond: (request, options) => {
        const body = UpdateNetworkSettingsSchema.safeParse(request.body);
        if (!body.success) return error(400, 'Bad Request', 'Invalid network settings');
        const saved: NetworkSettings = {
          ...current(options),
          allowedHosts: body.data.allowedHosts,
          source: 'user',
          updatedAt: FIXTURE_NOW,
        };
        return json(200, saved);
      },
      update: (response) =>
        response.status === 200
          ? { networkSettings: NetworkSettingsSchema.parse(JSON.parse(response.body)) }
          : {},
    },
  ],
} satisfies FixtureContribution;
