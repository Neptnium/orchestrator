import {
  SANDBOX_RESOURCE_TIERS,
  SANDBOX_SETTINGS_PAGE_PATH,
  SANDBOX_TIER_RESOURCES,
  type PolicySettings,
  type SandboxResourceTier,
} from '@app/protocol';
import { useRouter } from '@tanstack/react-router';
import type { InheritedLink, InheritedSource } from '../../ui/InheritedField';

/*
 * Where the project settings' inherited values come from (ST9). A project
 * field left empty falls back to the organization's policy (the sandbox
 * size) or to the server's configuration (the idle timeout, where agents
 * run, the sandbox image), which no page of the app sets. The organization's
 * environment variables apply unless the project sets the same name.
 */

/**
 * The page that sets the organization's sandbox size: Sandboxes, Settings
 * tab (it was on Policies).
 */
export const ORGANIZATION_POLICIES_PATH = SANDBOX_SETTINGS_PAGE_PATH;

/** The page that sets the organization's environment variables. */
export const ORGANIZATION_SECRETS_PATH = '/settings/organization/secrets';

/**
 * A value the server's configuration sets. The app cannot read it, so the
 * field names the level and who sets it.
 */
export const SERVER_DEFAULT: InheritedSource = {
  label: 'Server default',
  note: 'Set by the server administrator',
};

/**
 * The link to the page that sets the organization's sandbox size
 * (Sandboxes), followed in the app (the settings close, after asking about
 * unsaved changes).
 *
 * @returns The link.
 */
export function useOrganizationPoliciesLink(): InheritedLink {
  return useSettingsPageLink(ORGANIZATION_POLICIES_PATH, 'Settings › Sandboxes');
}

/**
 * The link to the organization's Secrets page (its environment variables),
 * followed in the app.
 *
 * @returns The link.
 */
export function useOrganizationSecretsLink(): InheritedLink {
  return useSettingsPageLink(ORGANIZATION_SECRETS_PATH, 'Settings › Organization › Secrets');
}

/**
 * A link to a settings page, followed by the router so the settings modal
 * asks about unsaved changes before it closes.
 *
 * @param href - The page's path.
 * @param label - The page's name in the navigation.
 * @returns The link.
 */
function useSettingsPageLink(href: string, label: string): InheritedLink {
  const router = useRouter();
  return {
    href,
    label,
    onNavigate: (to) => {
      void router.navigate({ href: to });
    },
  };
}

/** A CPU or memory field of a sandbox size tier. */
export type TierResource = (typeof SANDBOX_TIER_RESOURCES)[number];

/** Sandbox size values a project inherits, each absent when unknown. */
export interface InheritedSandboxSize {
  /** CPU (vCPU) and memory (bytes) of each tier. */
  tiers: Record<SandboxResourceTier, Partial<Record<TierResource, number>>>;
  /** Disk cap in bytes. */
  diskBytes?: number;
  /** Process cap. */
  pidsLimit?: number;
}

/**
 * The smallest of the values that are set.
 *
 * @param values - Candidate values, undefined where unset.
 * @returns Their minimum, or undefined when none is set.
 */
function smallest(...values: (number | undefined)[]): number | undefined {
  const set = values.filter((value): value is number => value !== undefined);
  return set.length === 0 ? undefined : Math.min(...set);
}

/**
 * The sandbox size a project inherits from its organization, resolved as the
 * server resolves it (`resolveSandboxTiers`, `sandboxResourcesFor`). The
 * response's `sandboxResourceBounds.inherited` holds the instance tiers
 * already resolved (each capped by the ceiling and the tier above); the
 * organization's values only lower them. Tiers go from the highest down:
 * the approval maximum, then the automatic maximum (never above it), then
 * the starting size (never above that). Disk and processes take the
 * smallest cap of the instance and organization policies; the server's own
 * configuration may lower them further, which this response does not carry.
 *
 * @param settings - The organization's policy response, or undefined while
 *   it loads or when the caller cannot read it.
 * @returns The inherited values; all absent without a policy.
 */
export function inheritedSandboxSize(settings: PolicySettings | undefined): InheritedSandboxSize {
  const tiers = {} as InheritedSandboxSize['tiers'];
  for (const tier of SANDBOX_RESOURCE_TIERS) tiers[tier] = {};
  if (settings === undefined) return { tiers };
  const own = settings.policy.sandboxResources;
  const inherited = settings.sandboxResourceBounds?.inherited;
  for (const resource of SANDBOX_TIER_RESOURCES) {
    let above: number | undefined;
    for (const tier of [...SANDBOX_RESOURCE_TIERS].reverse()) {
      const base = smallest(inherited?.[tier][resource], own?.[tier]?.[resource]);
      // Unknown (an older server without bounds, and no organization value):
      // a cap from above is not the value, so leave it out.
      if (base === undefined) continue;
      const value = smallest(base, above) ?? base;
      tiers[tier][resource] = value;
      above = value;
    }
  }
  const instance = settings.instanceDefaults.sandboxResources;
  const diskBytes = smallest(instance?.diskBytes, own?.diskBytes);
  const pidsLimit = smallest(instance?.pidsLimit, own?.pidsLimit);
  return {
    tiers,
    ...(diskBytes === undefined ? {} : { diskBytes }),
    ...(pidsLimit === undefined ? {} : { pidsLimit }),
  };
}
