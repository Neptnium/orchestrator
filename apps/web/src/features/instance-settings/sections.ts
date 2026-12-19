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
  ORGANIZATION_DATA_SETTINGS_PATH,
  PERSONAL_TOKENS_SETTINGS_PAGE_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
  SSO_SETTINGS_PAGE_PATH,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import type { IconName } from '../../ui/Icon';
import { meQuery } from '../auth/queries';
import { actionReason, organizationActor, useOrganizationAccess } from '../organizations/access';
import { ACCOUNT_SETTINGS_PATH } from './paths';

/** A settings section and the labels of its configurable rows. */
export interface SettingsSection {
  path: string;
  label: string;
  icon: IconName;
  rows: readonly string[];
}

const personal: readonly SettingsSection[] = [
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
];
const modelRouting: SettingsSection = {
  path: MODEL_ROUTING_SETTINGS_PAGE_PATH,
  label: 'Model routing',
  icon: 'globe',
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
};
const audit: SettingsSection = {
  path: AUDIT_LOG_SETTINGS_PAGE_PATH,
  label: 'Audit log',
  icon: 'shield',
  rows: ['Filters', 'Export CSV'],
};

/**
 * The settings navigation and search index share the same visibility rules.
 * @returns Personal and organization sections available to the current account.
 */
export function useSettingsSections() {
  const { data: me } = useQuery(meQuery());
  const current = me?.currentOrganization;
  const access = useOrganizationAccess(undefined);
  const instance = organizationActor(me, null);
  const organization: SettingsSection[] = [];

  // Admins edit the organization's context documents; members read them.
  if (current != null && access('organization.context.read') === null) {
    organization.push({
      path: CONTEXT_SETTINGS_PAGE_PATH,
      label: 'Context',
      icon: 'file',
      rows: ['New document', 'Version history', 'Always include in new sessions'],
    });
  }
  if (current != null && access('members.manage') === null) {
    organization.push(
      {
        path: '/settings/organization',
        label: 'Overview',
        icon: 'gear',
        rows: ['Organization name', 'Agent accounts', 'Allow sandbox credential sharing'],
      },
      { path: '/settings/organization/members', label: 'Members', icon: 'list', rows: ['Role'] },
      {
        path: '/settings/organization/teams',
        label: 'Teams',
        icon: 'list',
        rows: ['Members', 'Grants'],
      },
    );
    if (access('invitations.read') === null) {
      organization.push({
        path: '/settings/organization/invitations',
        label: 'Invitations',
        icon: 'message',
        rows: ['Invite by email'],
      });
    }
    organization.push({
      path: '/settings/organization/policies',
      label: 'Policies',
      icon: 'shield',
      rows: [
        'Allowed agents',
        'Agent execution modes',
        'Allowed models',
        'Extra egress hosts',
        'Custom image registries',
        'Allowed MCP servers',
      ],
    });
    if (access('organization.agent_instructions.read') === null) {
      organization.push({
        path: AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH,
        label: 'Agent instructions',
        icon: 'file',
        rows: ['Organization instructions', 'Built-in instructions'],
      });
    }
    if (access('provisioning.manage') === null) {
      organization.push({
        path: '/settings/organization/provisioning',
        label: 'Provisioning',
        icon: 'key',
        rows: ['SCIM connection', 'Group role mappings'],
      });
    }
    if (access('organization.data.read') === null) {
      organization.push({
        path: ORGANIZATION_DATA_SETTINGS_PATH,
        label: 'Data',
        icon: 'file',
        rows: ['Retention', 'Export data'],
      });
    }
    if (access('organization.secrets.read') === null) {
      organization.push({
        path: '/settings/organization/secrets',
        label: 'Secrets',
        icon: 'key',
        rows: ['Add variable'],
      });
    }
    if (access('budgets.read') === null) {
      organization.push({
        path: BUDGETS_SETTINGS_PAGE_PATH,
        label: 'Usage and budgets',
        icon: 'list',
        rows: [
          'Usage by member',
          'Agent account usage',
          'Daily limits',
          'Monthly tokens',
          'Monthly cost',
          'Concurrent sessions',
        ],
      });
    }
  }
  // Members reach their projects' memory from each project's settings (Memory tab).
  if (
    current != null &&
    access('members.manage') === null &&
    access('project.memory.read') === null
  ) {
    organization.push({
      path: MEMORY_SETTINGS_PAGE_PATH,
      label: 'Memory',
      icon: 'pin',
      rows: ['Organization policy', 'Proposals to review', 'Search memory'],
    });
  }
  if (actionReason(instance, 'source_control.read') === null) {
    organization.push({
      path: SOURCE_CONTROL_SETTINGS_PAGE_PATH,
      label: 'Source control',
      icon: 'branch',
      rows: ['Connections', 'GitHub', 'GitLab'],
    });
  }
  if (
    actionReason(instance, 'audit_log.read') === null ||
    (current != null && access('members.manage') === null && access('audit_log.read') === null)
  ) {
    organization.push(audit);
  }
  if (
    actionReason(instance, 'sandboxes.read') === null ||
    (current != null && access('sandboxes.read') === null)
  ) {
    organization.push({
      path: ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
      label: 'Sandboxes',
      icon: 'monitor',
      rows: ['Running', 'Paused', 'Location', 'CPU and memory'],
    });
  }
  if (actionReason(instance, 'instance.sso.read') === null) {
    organization.push({
      path: SSO_SETTINGS_PAGE_PATH,
      label: 'Single sign-on',
      icon: 'shield',
      rows: ['Identity providers', 'OpenID Connect', 'SAML'],
    });
  }
  if (actionReason(instance, 'instance.policies.read') === null) {
    organization.push({
      path: '/settings/policy-defaults',
      label: 'Policy defaults',
      icon: 'shield',
      rows: [
        'Allowed agents',
        'Agent execution modes',
        'Allowed models',
        'Extra egress hosts',
        'Custom image registries',
        'Allowed MCP servers',
      ],
    });
  }
  if (actionReason(instance, 'instance.model_routing.read') === null) {
    organization.push(modelRouting);
  }
  return { personal, organization };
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
