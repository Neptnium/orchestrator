import {
  ACCOUNT_DATA_SETTINGS_PATH,
  CONTEXT_SETTINGS_PAGE_PATH,
  ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
  MEMORY_SETTINGS_PAGE_PATH,
  AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH,
  AUDIT_LOG_SETTINGS_PAGE_PATH,
  BUDGETS_SETTINGS_PAGE_PATH,
  MODEL_ROUTING_SETTINGS_PAGE_PATH,
  NETWORK_SETTINGS_PAGE_PATH,
  AGENTS_SETTINGS_PAGE_PATH,
  SIGN_IN_SETTINGS_PAGE_PATH,
  ORGANIZATION_DATA_SETTINGS_PATH,
  PERSONAL_TOKENS_SETTINGS_PAGE_PATH,
  SANDBOX_SETTINGS_PAGE_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
  SSO_SETTINGS_PAGE_PATH,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import type { IconName } from '../../ui/Icon';
import { meQuery } from '../auth/queries';
import { actionReason, organizationActor, useOrganizationAccess } from '../organizations/access';
import { ACCOUNT_SETTINGS_PATH } from './paths';

/**
 * The settings navigation's groups, in display order: the user's own
 * settings, the current organization's, then the instance's.
 */
export const SETTINGS_GROUPS = [
  { id: 'personal', label: 'Personal' },
  { id: 'organization', label: 'Organization' },
  { id: 'instance', label: 'Instance' },
] as const;

/** The group a settings section is listed under ({@link SETTINGS_GROUPS}). */
export type SettingsGroupId = (typeof SETTINGS_GROUPS)[number]['id'];

/** A settings section and the labels of its configurable rows. */
export interface SettingsSection {
  path: string;
  label: string;
  icon: IconName;
  rows: readonly string[];
  /** The navigation group it is listed under. */
  group: SettingsGroupId;
}

const personal: readonly SettingsSection[] = (
  [
    { path: ACCOUNT_SETTINGS_PATH, label: 'Account', icon: 'gear', rows: ['Log out'] },
    {
      path: AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
      label: 'Agent accounts',
      icon: 'key',
      rows: [
        'Claude Code',
        'Codex',
        'Default account',
        'Sign in with the CLI',
        'Paste a key or token',
      ],
    },
    {
      path: PERSONAL_TOKENS_SETTINGS_PAGE_PATH,
      label: 'Tokens',
      icon: 'terminal',
      rows: ['Create a token', 'Name', 'Expiry', 'Scopes', 'Your tokens'],
    },
    {
      path: '/settings/notifications',
      label: 'Notifications',
      icon: 'bell',
      rows: ['Web Push', 'Slack', 'Microsoft Teams'],
    },
    {
      path: ACCOUNT_DATA_SETTINGS_PATH,
      label: 'Data',
      icon: 'file',
      rows: ['Export data', 'Delete account'],
    },
  ] satisfies Definition[]
).map((section): SettingsSection => ({ ...section, group: 'personal' }));

/** A section definition before it is given its group. */
type Definition = Omit<SettingsSection, 'group'>;

const POLICY_ROWS = [
  'Allowed agents',
  'Allowed models',
  'Projects can add their own hosts',
  'Custom image registries',
  'Allowed MCP servers',
];

/**
 * The settings navigation and search index share the same visibility rules.
 *
 * @remarks
 * Each organization or instance section keeps the icon it has had since the
 * admin pages got their own (no two share a glyph), and the order is the
 * settings navigation's. A section the user may not open is left out.
 *
 * @returns The personal sections, and in `organization` every organization
 * section followed by every instance section available to the current
 * account (each tagged with its {@link SettingsSection.group}).
 */
export function useSettingsSections() {
  const { data: me } = useQuery(meQuery());
  const current = me?.currentOrganization;
  const access = useOrganizationAccess(undefined);
  const instance = organizationActor(me, null);
  const inOrganization = current != null;
  const manager = inOrganization && access('members.manage') === null;
  const can = (action: Parameters<typeof access>[0]) => access(action) === null;
  const instanceCan = (action: Parameters<typeof actionReason>[1]) =>
    actionReason(instance, action) === null;

  const organization: Definition[] = [];
  const add = (visible: boolean, section: Definition) => {
    if (visible) organization.push(section);
  };
  add(manager, {
    path: '/settings/organization',
    label: 'Overview',
    icon: 'gear',
    rows: ['Organization name', 'Agent accounts', 'Allow sandbox credential sharing'],
  });
  add(manager, {
    path: '/settings/organization/members',
    label: 'Members',
    icon: 'users',
    rows: ['Role'],
  });
  add(manager, {
    path: '/settings/organization/teams',
    label: 'Teams',
    icon: 'teams',
    rows: ['Members', 'Grants'],
  });
  add(manager && can('invitations.read'), {
    path: '/settings/organization/invitations',
    label: 'Invitations',
    icon: 'mail',
    rows: ['Invite by email'],
  });
  add(instanceCan('instance.sso.read'), {
    path: SIGN_IN_SETTINGS_PAGE_PATH,
    label: 'Sign-in',
    icon: 'lock',
    rows: ['Stay signed in for', 'Single sign-on', 'Identity providers'],
  });
  add(instanceCan('instance.model_routing.read'), {
    path: AGENTS_SETTINGS_PAGE_PATH,
    label: 'Agents and models',
    icon: 'sparkle',
    rows: [
      'Model access',
      'Agents use the model gateway only',
      'Providers',
      'Anthropic address',
      'OpenAI address',
    ],
  });
  add(manager, {
    path: '/settings/organization/policies',
    label: 'Policies',
    icon: 'shield',
    rows: POLICY_ROWS,
  });
  add(instanceCan('instance.policies.read') || (manager && can('organization.policies.manage')), {
    path: NETWORK_SETTINGS_PAGE_PATH,
    label: 'Network',
    icon: 'globe',
    rows: [
      'Egress mode',
      'Allowed hosts',
      'Built-in list',
      'Project rules',
      'Projects can add their own hosts',
      'MCP servers',
    ],
  });
  add(manager && can('budgets.read'), {
    path: BUDGETS_SETTINGS_PAGE_PATH,
    label: 'Usage and budgets',
    icon: 'chart',
    rows: [
      'Usage by member',
      'Agent account usage',
      'Daily limits',
      'Monthly tokens',
      'Monthly cost',
      'Concurrent sessions',
    ],
  });
  add(instanceCan('sandboxes.read') || (inOrganization && can('sandboxes.read')), {
    path: ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
    label: 'Sandboxes',
    icon: 'monitor',
    rows: ['Running', 'Paused', 'Location', 'CPU and memory'],
  });
  add(instanceCan('sandboxes.read') || (inOrganization && can('sandboxes.read')), {
    path: SANDBOX_SETTINGS_PAGE_PATH,
    label: 'Sandbox settings',
    icon: 'sliders',
    rows: [
      'Size',
      'Server limits',
      'Running at once',
      'Stop when idle',
      'Isolation',
      'Project images',
    ],
  });
  // Members reach their projects' memory from each project's settings (Memory tab).
  add(manager && can('project.memory.read'), {
    path: MEMORY_SETTINGS_PAGE_PATH,
    label: 'Memory',
    icon: 'pin',
    rows: ['Organization policy', 'Proposals to review', 'Search memory'],
  });
  // Admins edit the organization's context documents; members read them.
  add(inOrganization && can('organization.context.read'), {
    path: CONTEXT_SETTINGS_PAGE_PATH,
    label: 'Context',
    icon: 'book',
    rows: ['New document', 'Version history', 'Always include in new sessions'],
  });
  add(manager && can('organization.agent_instructions.read'), {
    path: AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH,
    label: 'Agent instructions',
    icon: 'file',
    rows: ['Organization instructions', 'Built-in instructions'],
  });
  add(manager && can('organization.secrets.read'), {
    path: '/settings/organization/secrets',
    label: 'Secrets',
    icon: 'key',
    rows: ['Add variable'],
  });
  add(instanceCan('audit_log.read') || (manager && can('audit_log.read')), {
    path: AUDIT_LOG_SETTINGS_PAGE_PATH,
    label: 'Audit log',
    icon: 'scan',
    rows: ['Filters', 'Export CSV'],
  });
  add(manager && can('organization.data.read'), {
    path: ORGANIZATION_DATA_SETTINGS_PATH,
    label: 'Data',
    icon: 'database',
    rows: ['Retention', 'Installation defaults', 'Storage limits', 'Export data'],
  });

  const instanceSections: Definition[] = [];
  const addInstance = (visible: boolean, section: Definition) => {
    if (visible) instanceSections.push(section);
  };
  // Connections are an instance administrator's; the merge rules, on the
  // same page, are for whoever may change the organization's policy.
  addInstance(
    instanceCan('source_control.read') || (inOrganization && can('organization.policies.manage')),
    {
      path: SOURCE_CONTROL_SETTINGS_PAGE_PATH,
      label: 'Source control',
      icon: 'branch',
      rows: ['Connections', 'GitHub', 'GitLab', 'Merge rules', 'Approvals to merge'],
    },
  );
  addInstance(instanceCan('instance.sso.read'), {
    path: SSO_SETTINGS_PAGE_PATH,
    label: 'Single sign-on',
    icon: 'sign-in',
    rows: ['Identity providers', 'OpenID Connect', 'SAML'],
  });
  // SCIM provisioning is set per organization, but it configures the
  // instance's identity provider link: it sits with single sign-on.
  addInstance(manager && can('provisioning.manage'), {
    path: '/settings/organization/provisioning',
    label: 'Provisioning',
    icon: 'refresh',
    rows: ['SCIM connection', 'Group role mappings'],
  });
  addInstance(instanceCan('instance.model_routing.read'), {
    path: MODEL_ROUTING_SETTINGS_PAGE_PATH,
    label: 'Model routing',
    icon: 'route',
    rows: [
      'Data residency',
      'Allowed regions',
      'Claude Code',
      'Codex',
      'Restrict model requests to allowed processing regions',
      'Provider',
      'Processing regions',
      'Model ID mapping',
    ],
  });

  return {
    personal,
    organization: [
      ...organization.map((section): SettingsSection => ({ ...section, group: 'organization' })),
      ...instanceSections.map((section): SettingsSection => ({ ...section, group: 'instance' })),
    ],
  };
}

/**
 * Filters by the section label or its row labels.
 * @param section - An accessible settings section.
 * @param query - Search text.
 * @returns Matching row labels and whether the section label itself matches.
 */
export function matchSettings(section: SettingsSection, query: string) {
  const term = query.trim().toLowerCase();
  return {
    section: section.label.toLowerCase().includes(term),
    rows: section.rows.filter((label) => label.toLowerCase().includes(term)),
  };
}
