import {
  ACCOUNT_DATA_SETTINGS_PATH,
  ORGANIZATION_DATA_SETTINGS_PATH,
  AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  AUDIT_LOG_SETTINGS_PAGE_PATH,
  BUDGETS_SETTINGS_PAGE_PATH,
  MODEL_ROUTING_SETTINGS_PAGE_PATH,
  PERSONAL_TOKENS_SETTINGS_PAGE_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
  SSO_SETTINGS_PAGE_PATH,
  isAllowed,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import { Icon, type IconName } from '../../ui/Icon';
import { meQuery } from '../auth/queries';
import { organizationActor, useOrganizationAccess } from '../organizations/access';

/** Classes of a section link, as the settings modal's nav items (SPEC.md "Modal (project settings)"). */
const LINK_CLASS =
  'hov flex h-[34px] w-full flex-none items-center gap-2.5 rounded-nav px-2.5 text-ui text-ink-2 no-underline hover:text-ink-2 mobile:h-10 mobile:w-auto';

/**
 * One section link of the settings navigation.
 *
 * @param props - Destination, icon and text.
 * @returns The link, selected on its page.
 */
function SectionLink({ to, icon, label }: { to: string; icon: IconName; label: string }) {
  return (
    <Link
      to={to}
      activeOptions={{ exact: true }}
      className={LINK_CLASS}
      activeProps={{ className: 'bg-selected text-ink!' }}
    >
      <Icon name={icon} />
      <span className="flex-1 whitespace-nowrap">{label}</span>
    </Link>
  );
}

/**
 * Shared personal, organization and instance settings navigation.
 * @returns Settings links available to the signed-in account.
 */
export function SettingsNav() {
  const { data: me } = useQuery(meQuery());
  const navRef = useRef<HTMLElement>(null);
  const pathname = useLocation({ select: (location) => location.pathname });
  const current = me?.currentOrganization;
  const access = useOrganizationAccess(undefined);
  const instance = organizationActor(me, null);
  const sourceControl = isAllowed(instance, 'source_control.read');
  const globalAudit = isAllowed(instance, 'audit_log.read');
  const sso = isAllowed(instance, 'instance.sso.read');
  const policyDefaults = isAllowed(instance, 'instance.policies.read');
  const modelRouting = isAllowed(instance, 'instance.model_routing.read');

  useEffect(() => {
    const nav = navRef.current;
    if (nav === null || nav.scrollWidth <= nav.clientWidth) return;
    const selected = nav.querySelector('[aria-current="page"]');
    if (selected !== null && typeof selected.scrollIntoView === 'function') {
      selected.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [pathname]);

  return (
    <nav
      ref={navRef}
      aria-label="Settings sections"
      className="flex w-[230px] flex-none flex-col gap-0.5 border-r border-line bg-white/2 px-2.5 py-3.5 mobile:w-full mobile:flex-row mobile:gap-1 mobile:overflow-x-auto mobile:border-r-0 mobile:border-b mobile:px-3 mobile:py-2"
    >
      <div className="px-2.5 pt-0.5 pb-2 text-meta text-ink-3 mobile:hidden">Your settings</div>
      <SectionLink to={AGENT_ACCOUNTS_SETTINGS_PAGE_PATH} icon="key" label="Agent accounts" />
      <SectionLink to={PERSONAL_TOKENS_SETTINGS_PAGE_PATH} icon="terminal" label="Tokens" />
      <SectionLink to="/settings/notifications" icon="bell" label="Notifications" />
      <SectionLink to={ACCOUNT_DATA_SETTINGS_PATH} icon="file" label="Data" />
      {current != null && access('organization.read') === null && (
        <>
          <div className="px-2.5 pt-4 pb-2 text-meta text-ink-3 [overflow-wrap:anywhere] mobile:hidden">
            {current.name}
          </div>
          <SectionLink to="/settings/organization" icon="gear" label="General" />
          <SectionLink to="/settings/organization/members" icon="list" label="Members" />
          {access('invitations.read') === null && (
            <SectionLink
              to="/settings/organization/invitations"
              icon="message"
              label="Invitations"
            />
          )}
          <SectionLink to="/settings/organization/policies" icon="shield" label="Policies" />
          {access('provisioning.manage') === null && (
            <SectionLink to="/settings/organization/provisioning" icon="key" label="Provisioning" />
          )}
          {access('organization.data.read') === null && (
            <SectionLink to={ORGANIZATION_DATA_SETTINGS_PATH} icon="file" label="Data" />
          )}
          {access('organization.secrets.read') === null && (
            <SectionLink to="/settings/organization/secrets" icon="key" label="Secrets" />
          )}
          {access('budgets.read') === null && (
            <SectionLink to={BUDGETS_SETTINGS_PAGE_PATH} icon="list" label="Usage and budgets" />
          )}
          {!globalAudit && access('audit_log.read') === null && (
            <SectionLink to={AUDIT_LOG_SETTINGS_PAGE_PATH} icon="shield" label="Audit log" />
          )}
        </>
      )}
      {(sourceControl || globalAudit || sso || modelRouting || policyDefaults) && (
        <>
          <div className="px-2.5 pt-4 pb-2 text-meta text-ink-3 mobile:hidden">
            Instance settings
          </div>
          {sourceControl && (
            <SectionLink
              to={SOURCE_CONTROL_SETTINGS_PAGE_PATH}
              icon="branch"
              label="Source control"
            />
          )}
          {globalAudit && (
            <SectionLink to={AUDIT_LOG_SETTINGS_PAGE_PATH} icon="shield" label="Audit log" />
          )}
          {sso && <SectionLink to={SSO_SETTINGS_PAGE_PATH} icon="shield" label="Single sign-on" />}
          {policyDefaults && (
            <SectionLink to="/settings/policy-defaults" icon="shield" label="Policy defaults" />
          )}
          {modelRouting && (
            <SectionLink to={MODEL_ROUTING_SETTINGS_PAGE_PATH} icon="globe" label="Model routing" />
          )}
        </>
      )}
    </nav>
  );
}
