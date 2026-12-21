import {
  SANDBOX_RESOURCE_TIERS,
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

/** The page that sets the organization's sandbox size. */
export const ORGANIZATION_POLICIES_PATH = '/settings/organization/policies';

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
 * The link to the organization's Policies page, followed in the app (the
 * settings close, after asking about unsaved changes).
 *
 * @returns The link.
 */
export function useOrganizationPoliciesLink(): InheritedLink {
  return useSettingsPageLink(ORGANIZATION_POLICIES_PATH, 'Settings › Organization › Policies');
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
 * The sandbox size a project inherits from its organization: the
 * organization's value, else the instance's resolved tier, capped by the
 * installation ceiling. The server also caps each tier by the one above
 * (`resolveSandboxTiers`); an organization policy is ordered on save, so
 * that rarely changes what this shows.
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
  const bounds = settings.sandboxResourceBounds;
  for (const tier of SANDBOX_RESOURCE_TIERS) {
    for (const resource of SANDBOX_TIER_RESOURCES) {
      const value = own?.[tier]?.[resource] ?? bounds?.inherited[tier][resource];
      if (value === undefined) continue;
      tiers[tier][resource] =
        bounds === undefined ? value : Math.min(value, bounds.ceiling[resource]);
    }
  }
  const instance = settings.instanceDefaults.sandboxResources;
  const diskBytes = own?.diskBytes ?? instance?.diskBytes;
  const pidsLimit = own?.pidsLimit ?? instance?.pidsLimit;
  return {
    tiers,
    ...(diskBytes === undefined ? {} : { diskBytes }),
    ...(pidsLimit === undefined ? {} : { pidsLimit }),
  };
}
