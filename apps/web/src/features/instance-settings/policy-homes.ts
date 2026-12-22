import {
  AGENTS_SETTINGS_PAGE_PATH,
  NETWORK_SETTINGS_PAGE_PATH,
  ORGANIZATION_DATA_SETTINGS_PATH,
  SANDBOX_SETTINGS_PAGE_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
  type OrganizationPolicy,
} from '@app/protocol';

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
const agents = { path: AGENTS_SETTINGS_PAGE_PATH, page: 'Agents and models' };
const data = { path: ORGANIZATION_DATA_SETTINGS_PATH, page: 'Data' };
const sandboxes = { path: SANDBOX_SETTINGS_PAGE_PATH, page: 'Sandboxes' };

/**
 * The pages that edit each field of the organization policy (several when
 * the field's parts are edited apart).
 *
 * @remarks
 * Typed on every key of {@link OrganizationPolicy}: a new policy field does
 * not compile until it has a page, and a test opens each page and finds the
 * control. There is no Policies page: each field is edited on the page of
 * its subject. On Sandboxes, one control shows the server setting and the
 * policy's restriction in effect, and saving it makes it the one setting.
 */
export const POLICY_FIELD_HOMES: Record<
  keyof OrganizationPolicy,
  PolicyFieldHome | readonly PolicyFieldHome[]
> = {
  allowedAgents: { ...agents, name: 'Allowed agents', control: 'Limit the agents' },
  allowedModels: { ...agents, name: 'Allowed models', control: 'Limit the models' },
  maxApprovalMode: {
    ...agents,
    name: 'Maximum approval mode',
    control: 'Maximum approval mode',
  },
  allowAnonymousArtifactLinks: {
    ...data,
    name: 'Anonymous artifact links',
    control: 'Anonymous artifact links',
  },
  sandboxResources: [
    {
      ...sandboxes,
      name: 'Sandbox size',
      control: 'CPU (vCPU)',
      scope: 'form[aria-label="Size"]',
    },
    // The disk cap shows where the provider enforces one (or one is set).
    { ...sandboxes, name: 'Disk and process caps', control: 'Processes in one sandbox' },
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
    ...sandboxes,
    name: 'Isolation',
    control: 'Isolation of new sandboxes',
  },
  allowedImageRegistries: {
    ...sandboxes,
    name: 'Image registries',
    control: 'Registries projects may pull their image from',
  },
  allowDockerfileBuilds: {
    ...sandboxes,
    name: 'Dockerfile builds',
    control: 'Build from a Dockerfile',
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
 * The pages that edit a policy field.
 * @param field - A field of the organization policy.
 * @returns Its homes, one or more.
 */
export function policyFieldHomes(field: keyof OrganizationPolicy): readonly PolicyFieldHome[] {
  const home = POLICY_FIELD_HOMES[field];
  return 'path' in home ? [home] : home;
}
