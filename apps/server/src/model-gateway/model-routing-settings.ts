import {
  type ModelGatewayApi,
  type ModelRoutingSettings,
  ModelRoutingSettingsSchema,
  type ModelUpstream,
} from '@app/protocol';
import type { AppConfig } from '../config/config.js';
import type { DbOrTx } from '../db/database.js';

/** The instance row has no organization id. Other rows are organization overrides. */
export interface ModelRoutingSettingsTable {
  organization_id: string | null;
  settings: ModelRoutingSettings;
}

const DEFAULT_SETTINGS: ModelRoutingSettings = {
  anthropic: null,
  openai: null,
  allowedRegions: null,
};

/** The effective route and the instance/organization restrictions that apply to it. */
export interface ModelRouteSelection {
  /** Null represents the built-in direct vendor URL and API-key provider. */
  upstream: ModelUpstream | null;
  /** Every enabled list must allow every possible processing region. */
  allowlists: readonly (readonly string[])[];
}

/**
 * Reads and validates the stored instance and organization documents in one snapshot.
 * @param db - Database or transaction for the read.
 * @param organizationId - Server-resolved tenant id, or null for instance-only routing.
 * @returns The documents and a selector for their effective routes.
 */
export async function readModelRouting(
  db: DbOrTx,
  organizationId: string | null,
): Promise<{ instance: ModelRoutingSettings; select(api: ModelGatewayApi): ModelRouteSelection }> {
  const rows = await db
    .selectFrom('model_routing_settings')
    .selectAll()
    .where((eb) =>
      organizationId === null
        ? eb('organization_id', 'is', null)
        : eb.or([eb('organization_id', 'is', null), eb('organization_id', '=', organizationId)]),
    )
    .execute();
  const instance = rows.find((row) => row.organization_id === null)?.settings ?? DEFAULT_SETTINGS;
  const organization = rows.find((row) => row.organization_id !== null)?.settings;
  const settings = ModelRoutingSettingsSchema.parse(instance);
  const override =
    organization === undefined ? undefined : ModelRoutingSettingsSchema.parse(organization);
  return {
    instance: settings,
    select: (api) => ({
      upstream: override?.[api] ?? settings[api],
      allowlists: [settings.allowedRegions, override?.allowedRegions].filter(
        (list) => list !== null && list !== undefined,
      ),
    }),
  };
}

/**
 * Atomically replaces a routing document for one scope.
 * @param db - Database or transaction for the write.
 * @param organizationId - Server-resolved tenant id, or null for the instance.
 * @param settings - Validated target and residency settings.
 * @returns The persisted settings.
 */
export async function writeModelRouting(
  db: DbOrTx,
  organizationId: string | null,
  settings: ModelRoutingSettings,
): Promise<ModelRoutingSettings> {
  const row = await db
    .insertInto('model_routing_settings')
    .values({ organization_id: organizationId, settings })
    .onConflict((conflict) => conflict.column('organization_id').doUpdateSet({ settings }))
    .returning('settings')
    .executeTakeFirstOrThrow();
  return row.settings;
}

/**
 * Checks the configured processing locations before allowing any upstream traffic.
 * @param selection - Effective route and its residency restrictions.
 * @returns Whether the selected upstream is eligible.
 */
export function residencyAllows({ upstream, allowlists }: ModelRouteSelection): boolean {
  if (allowlists.length === 0) return true;
  if (upstream === null) return false;
  if (
    'baseUrl' in upstream &&
    ['api.anthropic.com', 'api.openai.com'].includes(new URL(upstream.baseUrl).hostname)
  ) {
    return false;
  }
  const regions = 'regions' in upstream ? upstream.regions : [upstream.region];
  return (
    regions.length > 0 &&
    regions.every(
      (region) => region !== 'global' && allowlists.every((allowed) => allowed.includes(region)),
    )
  );
}

/**
 * Checks whether a route can use the session owner's API key.
 * @param config - Server configuration, which pins the trusted direct endpoints.
 * @param api - The gateway client API.
 * @param upstream - Explicit target, or null for the server default.
 * @returns True when the route uses the operator-configured endpoint and has no credential alias.
 */
export function usesAgentApiKey(
  config: AppConfig,
  api: ModelGatewayApi,
  upstream: ModelUpstream | null,
): boolean {
  return (
    upstream === null ||
    ('baseUrl' in upstream &&
      upstream.credentialAlias === undefined &&
      upstream.baseUrl === config.modelGateway.upstreams[api])
  );
}

/**
 * Checks the presence of server credentials for explicitly configured targets.
 * @param config - Server configuration.
 * @param upstream - Explicit model provider.
 * @returns Whether credentials of the selected type and alias are present.
 */
export function hasModelCredentials(config: AppConfig, upstream: ModelUpstream): boolean {
  if (upstream.provider === 'bedrock') return config.modelGateway.credentials.aws !== null;
  return config.modelGateway.credentials.key(upstream.provider, upstream.credentialAlias) !== null;
}
