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
 * The link to the size of sandboxes on Settings › Sandboxes, where the
 * starting size a project inherits and its upper limit are set.
 *
 * @returns The link.
 */
export function useSandboxSizeLink(): InheritedLink {
  return useSettingsPageLink(SANDBOX_SETTINGS_PAGE_PATH, 'Settings › Sandboxes › Size');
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
  /** CPU (vCPU) and memory (bytes) of each workspace tier. */
  tiers: Record<SandboxResourceTier, Partial<Record<TierResource, number>>>;
}

/**
 * The workspace's sandbox tiers, resolved as the server resolves them
 * (`resolveSandboxTiers`): the organization's policy sets each tier up to
 * the server limit (`sandboxResourceBounds.ceiling`); an unset starting size
 * is the installation's (`sandboxResourceBounds.inherited.default`), an
 * unset automatic maximum the larger of the starting sizes, an unset
 * approval maximum the server limit. Each tier is then capped by the one
 * above. A project's starting size replaces the first, up to the second.
 *
 * @param settings - The organization's policy response, or undefined while
 *   it loads or when the caller cannot read it.
 * @returns The tiers; all absent without a policy, and only the policy's
 *   own values from an older server that sends no bounds.
 */
export function inheritedSandboxSize(settings: PolicySettings | undefined): InheritedSandboxSize {
  const tiers = {} as InheritedSandboxSize['tiers'];
  for (const tier of SANDBOX_RESOURCE_TIERS) tiers[tier] = {};
  if (settings === undefined) return { tiers };
  const own = settings.policy.sandboxResources;
  const bounds = settings.sandboxResourceBounds;
  for (const resource of SANDBOX_TIER_RESOURCES) {
    if (bounds === undefined) {
      for (const tier of SANDBOX_RESOURCE_TIERS) {
        const value = own?.[tier]?.[resource];
        if (value !== undefined) tiers[tier][resource] = value;
      }
      continue;
    }
    const installation = bounds.inherited.default[resource];
    const seed = own?.default?.[resource] ?? installation;
    const approval = Math.min(
      own?.approvalMax?.[resource] ?? bounds.ceiling[resource],
      bounds.ceiling[resource],
    );
    const auto = Math.min(
      own?.autoApproveMax?.[resource] ?? Math.max(seed, installation),
      approval,
    );
    tiers.default[resource] = Math.min(seed, auto);
    tiers.autoApproveMax[resource] = auto;
    tiers.approvalMax[resource] = approval;
  }
  return { tiers };
}
