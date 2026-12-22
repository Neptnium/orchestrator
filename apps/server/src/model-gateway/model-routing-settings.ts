import {
  type ModelGatewayApi,
  type ModelRoutingSettings,
  ModelRoutingSettingsSchema,
  type ModelUpstream,
} from '@app/protocol';
import type { AppConfig } from '../config/config.js';
import type { DbOrTx } from '../db/database.js';
import { readInstallationSettingFields } from '../auth/installation-setting-page.js';
import { agentsArea } from '../settings/areas/agents.js';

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

/** A route with the address its direct provider has (see {@link readModelAccessRouting}). */
export interface ModelAccessSelection extends ModelRouteSelection {
  /**
   * Address of the direct provider of this API (Settings, Agents and models,
   * Providers): where a route without an explicit upstream goes.
   */
  directBaseUrl: string;
}

/** How real agents reach their model: the "Agents and models" installation settings. */
export interface ModelAccessSettings {
  /** Whether real agents must reach their model through the gateway. */
  gatewayOnly: boolean;
  /** Address of the direct provider of each gateway API. */
  baseUrls: Readonly<Record<ModelGatewayApi, string>>;
}

/**
 * Reads the model access settings in effect: from the installation settings
 * store, or from the environment while the area has not been imported (see
 * `readInstallationSettingFields`).
 * @param db - Database or transaction for the read.
 * @param config - Server configuration: what the environment gives.
 * @returns The gateway-only switch and the direct provider addresses.
 */
export async function readModelAccess(db: DbOrTx, config: AppConfig): Promise<ModelAccessSettings> {
  const fields = await readInstallationSettingFields(db, agentsArea.fromConfig(config));
  return {
    gatewayOnly: fields['agents.gatewayOnly'].value,
    baseUrls: {
      anthropic: fields['agents.anthropicBaseUrl'].value,
      openai: fields['agents.openaiBaseUrl'].value,
    },
  };
}

/** The routing documents of a scope: the instance's and the organization's override. */
export interface ModelRouting {
  /** The instance document. */
  instance: ModelRoutingSettings;
  /**
   * Gives the effective route of one API.
   * @param api - The gateway client API.
   * @returns The route and its residency restrictions.
   */
  select(api: ModelGatewayApi): ModelRouteSelection;
}

/** {@link ModelRouting} with the model access settings in effect. */
export interface ModelAccessRouting extends ModelRouting {
  /** Whether real agents must reach their model through the gateway. */
  gatewayOnly: boolean;
  /**
   * Gives the effective route of one API.
   * @param api - The gateway client API.
   * @returns The route, its residency restrictions and the direct address.
   */
  select(api: ModelGatewayApi): ModelAccessSelection;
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
): Promise<ModelRouting> {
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
 * Reads the routing documents of a scope with the model access settings in
 * effect (gateway-only switch, direct addresses), for every check that
 * decides how an agent reaches its model.
 * @param db - Database or transaction for the reads: pass the caller's
 *   transaction for one consistent view.
 * @param config - Server configuration: what the environment gives while
 *   the `agents` area has not been imported.
 * @param organizationId - Server-resolved tenant id, or null for instance-only routing.
 * @returns The documents, the gateway-only switch and a selector for the effective routes.
 */
export async function readModelAccessRouting(
  db: DbOrTx,
  config: AppConfig,
  organizationId: string | null,
): Promise<ModelAccessRouting> {
  const access = await readModelAccess(db, config);
  const routing = await readModelRouting(db, organizationId);
  return {
    instance: routing.instance,
    gatewayOnly: access.gatewayOnly,
    select: (api) => ({ ...routing.select(api), directBaseUrl: access.baseUrls[api] }),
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
 * @param selection - The effective route, with the direct provider address
 *   the administrator set (Settings, Agents and models, Providers).
 * @returns True when the route uses the direct provider address and has no credential alias.
 */
export function usesAgentApiKey({
  upstream,
  directBaseUrl,
}: Pick<ModelAccessSelection, 'upstream' | 'directBaseUrl'>): boolean {
  return (
    upstream === null ||
    ('baseUrl' in upstream &&
      upstream.credentialAlias === undefined &&
      upstream.baseUrl === directBaseUrl)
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
