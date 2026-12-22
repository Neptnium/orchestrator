import {
  NETWORK_SETTINGS_PAGE_PATH,
  SANDBOX_SETTINGS_PAGE_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
  type OrganizationPolicy,
} from '@app/protocol';
import { POLICIES_SETTINGS_PATH } from './redirects';

/** Where a field of the organization policy is edited. */
export interface PolicyFieldHome {
  /** The settings page. */
  path: string;
  /** The page's name in the settings navigation. */
  page: string;
  /** The setting's plain name, for the list of moved settings. */
  name: string;
  /**
   * The start of the accessible name of the control that edits it on that
   * page (a team's approvals control ends with the team's name).
   */
  control: string;
  /** A selector the control is inside, when its name is not unique on the page. */
  scope?: string;
}

const network = { path: NETWORK_SETTINGS_PAGE_PATH, page: 'Network' };
const sourceControl = { path: SOURCE_CONTROL_SETTINGS_PAGE_PATH, page: 'Source control' };
const policies = { path: POLICIES_SETTINGS_PATH, page: 'Policies' };
const sandboxes = { path: SANDBOX_SETTINGS_PAGE_PATH, page: 'Sandboxes' };

/**
 * The pages that edit each field of the organization policy (several when
 * the field's parts are edited apart).
 *
 * @remarks
 * Typed on every key of {@link OrganizationPolicy}: a new policy field does
 * not compile until it has a page, and a test opens each page and finds the
 * control. The fields still on Policies have no subject page yet: the
 * Sandboxes page edits the server's isolation, registries and Dockerfile
 * builds, and the policy's own ones still apply on top. Running at once has
 * one home, the Sandboxes page.
 */
export const POLICY_FIELD_HOMES: Record<
  keyof OrganizationPolicy,
  PolicyFieldHome | readonly PolicyFieldHome[]
> = {
  allowedAgents: { ...policies, name: 'Allowed agents', control: 'Limit the allowed agents' },
  allowedModels: {
    ...policies,
    name: 'Allowed models',
    control: 'Require an explicitly allowed model',
  },
  maxApprovalMode: {
    ...policies,
    name: 'Maximum approval mode',
    control: 'Maximum approval mode',
  },
  allowAnonymousArtifactLinks: {
    ...policies,
    name: 'Anonymous artifact links',
    control: 'Block anonymous artifact links',
  },
  sandboxResources: [
    {
      ...sandboxes,
      name: 'Sandbox size',
      control: 'CPU (vCPU)',
      scope: 'form[aria-label="Size"]',
    },
    { ...policies, name: 'Disk and process caps', control: 'Disk (GiB)' },
  ],
  // Moved to Running at once (migration running-at-once): the policy no
  // longer holds it.
  sandboxConcurrency: {
    ...sandboxes,
    name: 'Sandboxes running at once',
    control: 'Sandboxes per person',
    scope: 'form[aria-label="Running at once"]',
  },
  requireHardenedSandbox: {
    ...policies,
    name: 'Isolation',
    control: 'Require hardened sandboxes',
  },
  allowedImageRegistries: {
    ...policies,
    name: 'Image registries',
    control: 'Limit custom image registries',
  },
  allowDockerfileBuilds: {
    ...policies,
    name: 'Dockerfile builds',
    control: 'Block Dockerfile builds',
  },
  requireRestrictedEgress: {
    ...network,
    name: 'Restricted egress',
    control: 'Require restricted egress',
  },
  allowedExtraHosts: {
    ...network,
    name: 'Hosts projects add',
    control: 'Projects can add their own hosts',
  },
  allowedMcpServers: { ...network, name: 'MCP servers', control: 'Limit the MCP servers' },
  requirePullRequestReview: {
    ...sourceControl,
    name: 'Review before merging',
    control: 'Require the git host to enforce review on the base branch',
  },
  approvalsToMerge: {
    ...sourceControl,
    name: 'Approvals to merge',
    control: 'Approvals to merge',
  },
};

/**
 * The settings that left the Policies page, grouped by the page that holds
 * them now, in policy field order.
 *
 * @returns One entry per page, with the settings' plain names.
 */
export function movedPolicySettings(): { path: string; page: string; names: string[] }[] {
  const pages = new Map<string, { path: string; page: string; names: string[] }>();
  for (const home of Object.values(POLICY_FIELD_HOMES).flat()) {
    if (home.path === POLICIES_SETTINGS_PATH) continue;
    const entry = pages.get(home.path) ?? { path: home.path, page: home.page, names: [] };
    entry.names.push(home.name);
    pages.set(home.path, entry);
  }
  return [...pages.values()];
}

/**
 * The pages that edit a policy field.
 * @param field - A field of the organization policy.
 * @returns Its homes, one or more.
 */
export function policyFieldHomes(field: keyof OrganizationPolicy): readonly PolicyFieldHome[] {
  const home = POLICY_FIELD_HOMES[field];
  return 'path' in home ? [home] : home;
}
