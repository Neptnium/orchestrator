import {
  ACCOUNT_DATA_SETTINGS_PATH,
  CONTEXT_SETTINGS_PAGE_PATH,
  ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
  MEMORY_SETTINGS_PAGE_PATH,
  AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH,
  AUDIT_LOG_SETTINGS_PAGE_PATH,
  BUDGETS_SETTINGS_PAGE_PATH,
  NETWORK_SETTINGS_PAGE_PATH,
  AGENTS_SETTINGS_PAGE_PATH,
  SIGN_IN_SETTINGS_PAGE_PATH,
  ORGANIZATION_DATA_SETTINGS_PATH,
  PERSONAL_TOKENS_SETTINGS_PAGE_PATH,
  SANDBOX_SETTINGS_PAGE_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import type { IconName } from '../../ui/Icon';
import { meQuery } from '../auth/queries';
import { actionReason, organizationActor, useOrganizationAccess } from '../organizations/access';
import { ACCOUNT_SETTINGS_PATH } from './paths';

/**
 * The settings navigation's groups, in display order: the user's own
 * settings, the current organization's, then the instance's (the server's
 * links to identity providers, model providers and git hosts).
 */
export const SETTINGS_GROUPS = [
  { id: 'personal', label: 'Personal' },
  { id: 'organization', label: 'Organization' },
  { id: 'instance', label: 'Instance' },
] as const;

/** The group a settings section is listed under ({@link SETTINGS_GROUPS}). */
export type SettingsGroupId = (typeof SETTINGS_GROUPS)[number]['id'];

/** A searchable label and the page that holds it. */
export interface SettingsEntry {
  /** The row's label, as the page shows it, or a name it had before. */
  label: string;
  /** The page that holds it (the section's own, or one of its tabs). */
  path: string;
  /** True for a name the setting or page had before the navigation was regrouped. */
  former: boolean;
}

/** One tab of a section that groups several pages on one subject. */
export interface SettingsTab {
  /** The tab's page. */
  path: string;
  /** The tab's label. */
  label: string;
}

/** A settings section and the labels of its configurable rows. */
export interface SettingsSection {
  /** The page the navigation opens: the section's own, or its first tab the user may open. */
  path: string;
  label: string;
  icon: IconName;
  /**
   * Every label search matches, current and former (the command palette
   * uses them as keywords).
   */
  rows: readonly string[];
  /** The same labels with the page that holds each. */
  entries: readonly SettingsEntry[];
  /** The tabs the user may open, in order; empty for a single page. */
  tabs: readonly SettingsTab[];
  /** The navigation group it is listed under. */
  group: SettingsGroupId;
}

/** A page of a section, before the visibility rules are applied. */
interface PageDefinition {
  path: string;
  /** Its tab label, for a section with tabs. */
  label?: string;
  rows: readonly string[];
  /** Names its rows or the page had before (search still finds them). */
  former?: readonly string[];
  /** Whether the user may open it; true when absent. */
  visible?: boolean;
}

/** A section before the visibility rules are applied. */
interface SectionDefinition {
  label: string;
  icon: IconName;
  /** One page, or several shown as tabs ({@link PageDefinition.label} each). */
  pages: readonly PageDefinition[];
  /** Whether the pages are tabs of the section. */
  tabbed?: boolean;
}

/**
 * Applies the visibility rules to a section definition.
 *
 * @param group - The group it is listed under.
 * @param definition - The section and its pages.
 * @returns The section, or null when the user may open none of its pages.
 */
function build(group: SettingsGroupId, definition: SectionDefinition): SettingsSection | null {
  const pages = definition.pages.filter((page) => page.visible !== false);
  const first = pages[0];
  if (first === undefined) return null;
  const entries = pages.flatMap((page): SettingsEntry[] => [
    ...(definition.tabbed === true && page.label !== undefined
      ? [{ label: page.label, path: page.path, former: false }]
      : []),
    ...page.rows.map((label) => ({ label, path: page.path, former: false })),
    ...(page.former ?? []).map((label) => ({ label, path: page.path, former: true })),
  ]);
  return {
    path: first.path,
    label: definition.label,
    icon: definition.icon,
    rows: entries.map(({ label }) => label),
    entries,
    tabs:
      definition.tabbed === true
        ? pages.map((page) => ({ path: page.path, label: page.label ?? definition.label }))
        : [],
    group,
  };
}

/**
 * The paths a section's pages live at.
 * @param section - A settings section.
 * @returns Its tabs' paths, or its own path.
 */
export function sectionPaths(section: SettingsSection): string[] {
  return section.tabs.length === 0 ? [section.path] : section.tabs.map(({ path }) => path);
}

/**
 * Finds the section, and its tab, a location belongs to.
 *
 * @remarks
 * A page is the section's on its own address and on the addresses under it
 * (a member's page under Members), but a page that other sections' pages
 * live under (Account at `/settings`, General at `/settings/organization`)
 * only on its own address. The most specific address wins.
 *
 * @param sections - The sections the user may open.
 * @param pathname - The router's pathname.
 * @returns The section, the tab (when the section has tabs) and whether the
 * location is that page itself rather than a page under it; null when no
 * section holds the location.
 */
export function findSettingsLocation(
  sections: readonly SettingsSection[],
  pathname: string,
): { section: SettingsSection; tab: SettingsTab | null; exact: boolean } | null {
  const pages = sections.flatMap((section) =>
    sectionPaths(section).map((path) => ({
      section,
      path,
      tab: section.tabs.find((tab) => tab.path === path) ?? null,
    })),
  );
  const parents = new Set(
    pages
      .filter(({ path }) => pages.some((other) => other.path.startsWith(`${path}/`)))
      .map(({ path }) => path),
  );
  const match = pages
    .filter(
      ({ path }) => pathname === path || (!parents.has(path) && pathname.startsWith(`${path}/`)),
    )
    .sort((a, b) => b.path.length - a.path.length)[0];
  return match === undefined
    ? null
    : { section: match.section, tab: match.tab, exact: match.path === pathname };
}

/**
 * The settings navigation and search index share the same visibility rules.
 *
 * @remarks
 * Sixteen sections on one subject each. A subject that spans several pages
 * lists them as tabs (People: members, teams, invitations); each page keeps
 * its address. Every section has its own icon, and a section or tab the
 * user may not open is left out. Former page and field names stay
 * searchable and lead to the page that holds the setting now.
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

  const personal: SectionDefinition[] = [
    {
      label: 'Account',
      icon: 'gear',
      tabbed: true,
      pages: [
        { path: ACCOUNT_SETTINGS_PATH, label: 'Profile', rows: ['Log out'] },
        {
          path: ACCOUNT_DATA_SETTINGS_PATH,
          label: 'Your data',
          rows: ['Export data', 'Delete account'],
          former: ['Data'],
        },
      ],
    },
    {
      label: 'Agent accounts',
      icon: 'key',
      pages: [
        {
          path: AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
          rows: [
            'Claude Code',
            'Codex',
            'Default account',
            'Sign in with the CLI',
            'Paste a key or token',
          ],
        },
      ],
    },
    {
      label: 'Tokens',
      icon: 'terminal',
      pages: [
        {
          path: PERSONAL_TOKENS_SETTINGS_PAGE_PATH,
          rows: ['Create a token', 'Name', 'Expiry', 'Scopes', 'Your tokens'],
        },
      ],
    },
    {
      label: 'Notifications',
      icon: 'bell',
      pages: [{ path: '/settings/notifications', rows: ['Web Push', 'Slack', 'Microsoft Teams'] }],
    },
  ];

  const organization: SectionDefinition[] = [
    {
      label: 'General',
      icon: 'gear',
      pages: [
        {
          path: '/settings/organization',
          rows: ['Organization name', 'Agent accounts', 'Allow sandbox credential sharing'],
          former: ['Overview'],
          visible: manager,
        },
      ],
    },
    {
      label: 'People',
      icon: 'users',
      tabbed: true,
      pages: [
        {
          path: '/settings/organization/members',
          label: 'Members',
          rows: ['Role'],
          visible: manager,
        },
        {
          path: '/settings/organization/teams',
          label: 'Teams',
          rows: ['Team members', 'Grants'],
          visible: manager,
        },
        {
          path: '/settings/organization/invitations',
          label: 'Invitations',
          rows: ['Invite by email'],
          visible: manager && can('invitations.read'),
        },
      ],
    },
    {
      label: 'Sandboxes',
      icon: 'monitor',
      tabbed: true,
      pages: [
        {
          path: SANDBOX_SETTINGS_PAGE_PATH,
          label: 'Settings',
          rows: [
            'Size',
            'Server limits',
            'Processes in one sandbox',
            'Disk of one sandbox',
            'Running at once',
            'Sandboxes per person',
            'Sandboxes per project',
            'Stop when idle',
            'Isolation',
            'Isolation of new sandboxes',
            'Project images',
            'Registries projects may pull their image from',
            'Build from a Dockerfile',
          ],
          // The page's former name, and the names these fields had on the
          // former Policies page and in the budgets.
          former: [
            'Sandbox settings',
            'Sandbox resources',
            'Automatic approval maximum',
            'Approval maximum',
            'Disk',
            'Processes',
            'Require hardened sandboxes',
            'Active sandboxes per user',
            'Active sandboxes per project',
            'Concurrent sessions',
            'Custom image registries',
            'Block Dockerfile builds',
          ],
          visible: instanceCan('sandboxes.read') || (inOrganization && can('sandboxes.read')),
        },
        {
          path: ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
          label: 'Running',
          rows: ['Paused', 'Location', 'CPU and memory'],
          visible: instanceCan('sandboxes.read') || (inOrganization && can('sandboxes.read')),
        },
      ],
    },
    {
      label: 'Network',
      icon: 'globe',
      pages: [
        {
          path: NETWORK_SETTINGS_PAGE_PATH,
          rows: [
            'Egress mode',
            'Allowed hosts',
            'Built-in list',
            'Project rules',
            'Projects can add their own hosts',
            'MCP servers',
          ],
          // The names these fields had on Policies.
          former: [
            'Require restricted egress',
            'Allowed MCP servers',
            'Limit the allowed MCP servers',
          ],
          visible:
            instanceCan('instance.policies.read') ||
            (manager && can('organization.policies.manage')),
        },
      ],
    },
    {
      label: 'Knowledge',
      icon: 'book',
      tabbed: true,
      pages: [
        {
          path: AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH,
          label: 'Instructions',
          rows: ['Organization instructions', 'Built-in instructions'],
          former: ['Agent instructions'],
          visible: manager && can('organization.agent_instructions.read'),
        },
        // Admins edit the organization's context documents; members read them.
        {
          path: CONTEXT_SETTINGS_PAGE_PATH,
          label: 'Context',
          rows: ['New document', 'Version history', 'Always include in new sessions'],
          visible: inOrganization && can('organization.context.read'),
        },
        // Members reach their projects' memory from each project's settings (Memory tab).
        {
          path: MEMORY_SETTINGS_PAGE_PATH,
          label: 'Memory',
          rows: ['Organization policy', 'Proposals to review', 'Search memory'],
          visible: manager && can('project.memory.read'),
        },
      ],
    },
    {
      label: 'Secrets',
      icon: 'key',
      pages: [
        {
          path: '/settings/organization/secrets',
          rows: ['Add variable'],
          visible: manager && can('organization.secrets.read'),
        },
      ],
    },
    {
      label: 'Usage and budgets',
      icon: 'chart',
      pages: [
        {
          path: BUDGETS_SETTINGS_PAGE_PATH,
          rows: [
            'Usage by member',
            'Agent account usage',
            'Daily limits',
            'Monthly tokens',
            'Monthly cost',
          ],
          visible: manager && can('budgets.read'),
        },
      ],
    },
    {
      label: 'Data',
      icon: 'database',
      pages: [
        {
          path: ORGANIZATION_DATA_SETTINGS_PATH,
          rows: [
            'Retention',
            'Installation defaults',
            'Storage limits',
            'Export data',
            'Public links',
            'Anonymous artifact links',
          ],
          // The name this field had on the former Policies page.
          former: ['Block anonymous artifact links'],
          // Owners read the data settings; an admin who may change the
          // policy edits the public links rule on the same page.
          visible:
            manager && (can('organization.data.read') || can('organization.policies.manage')),
        },
      ],
    },
    {
      label: 'Audit log',
      icon: 'scan',
      pages: [
        {
          path: AUDIT_LOG_SETTINGS_PAGE_PATH,
          rows: ['Filters', 'Export CSV'],
          visible: instanceCan('audit_log.read') || (manager && can('audit_log.read')),
        },
      ],
    },
  ];

  const instanceSections: SectionDefinition[] = [
    {
      // Single sign-on is an instance administrator's; SCIM provisioning is
      // set per organization, but it configures the same identity provider.
      label: 'Sign-in',
      icon: 'lock',
      tabbed: true,
      pages: [
        {
          path: SIGN_IN_SETTINGS_PAGE_PATH,
          label: 'Single sign-on',
          rows: ['Stay signed in for', 'Identity providers', 'OpenID Connect', 'SAML'],
          visible: instanceCan('instance.sso.read'),
        },
        {
          path: '/settings/organization/provisioning',
          label: 'Provisioning',
          rows: ['SCIM connection', 'Group role mappings'],
          visible: manager && can('provisioning.manage'),
        },
      ],
    },
    {
      label: 'Agents and models',
      icon: 'sparkle',
      pages: [
        {
          path: AGENTS_SETTINGS_PAGE_PATH,
          rows: [
            'What may run',
            'Limit the agents',
            'Limit the models',
            'Maximum approval mode',
            'Model access',
            'Agents use the model gateway only',
            'Providers',
            'Anthropic address',
            'OpenAI address',
            'Data residency',
            'Allowed regions',
            'Restrict model requests to allowed processing regions',
            'Processing regions',
            'Model ID mapping',
          ],
          // The page's former name, and the names these fields had on the
          // former Policies page.
          former: [
            'Model routing',
            'Allowed agents',
            'Allowed models',
            'Limit the allowed agents',
            'Require an explicitly allowed model',
          ],
          // What may run is for whoever may change the organization's
          // policy; the routing below it is an instance administrator's.
          visible:
            instanceCan('instance.model_routing.read') ||
            (manager && can('organization.policies.manage')),
        },
      ],
    },
    {
      // Connections are an instance administrator's; the merge rules, on the
      // same page, are for whoever may change the organization's policy.
      label: 'Source control',
      icon: 'branch',
      pages: [
        {
          path: SOURCE_CONTROL_SETTINGS_PAGE_PATH,
          rows: ['Connections', 'GitHub', 'GitLab', 'Merge rules', 'Approvals to merge'],
          // The name this field had on Policies.
          former: ['Require review before merging'],
          visible:
            instanceCan('source_control.read') ||
            (inOrganization && can('organization.policies.manage')),
        },
      ],
    },
  ];

  const sections = (group: SettingsGroupId, definitions: readonly SectionDefinition[]) =>
    definitions.flatMap((definition) => build(group, definition) ?? []);

  return {
    personal: sections('personal', personal),
    organization: [
      ...sections('organization', organization),
      ...sections('instance', instanceSections),
    ],
  };
}

/**
 * Filters by the section label or its row labels, current or former.
 * @param section - An accessible settings section.
 * @param query - Search text.
 * @returns The matching rows (each with its page) and whether the section
 * label itself matches.
 */
export function matchSettings(section: SettingsSection, query: string) {
  const term = query.trim().toLowerCase();
  return {
    section: section.label.toLowerCase().includes(term),
    rows: section.entries.filter(({ label }) => label.toLowerCase().includes(term)),
  };
}
