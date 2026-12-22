import type { OrganizationPolicy, PolicySettings, TeamIdentity } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { useCurrentOrganization } from '../organizations/access';
import { adminMemberKeys, adminMembersApi } from './api';

/** One line of a policy layer. */
interface PolicyLine {
  label: string;
  value: (policy: OrganizationPolicy) => string;
}

const LINES: readonly PolicyLine[] = [
  {
    label: 'Network',
    value: (policy) =>
      policy.requireRestrictedEgress === true
        ? `Allowlist${policy.allowedExtraHosts === undefined ? '' : ` · ${policy.allowedExtraHosts.length} ${policy.allowedExtraHosts.length === 1 ? 'host' : 'hosts'}`}`
        : 'Open',
  },
  {
    label: 'Pull request review',
    value: (policy) => (policy.requirePullRequestReview === true ? 'Required' : 'Optional'),
  },
  {
    label: 'Approvals to merge',
    value: (policy) => String(policy.approvalsToMerge ?? 0),
  },
  {
    label: 'Approval mode',
    value: (policy) => policy.maxApprovalMode ?? 'Any',
  },
  {
    label: 'Agents',
    value: (policy) =>
      policy.allowedAgents === undefined ? 'Any' : `${policy.allowedAgents.length} allowed`,
  },
];

/**
 * The policy layers that apply to the organization's projects, read-only:
 * the organization's policy, the one policy layer, then the teams that ask
 * for more approvals to merge.
 *
 * @param props - The policy settings. `instanceLink` is no longer used: the
 *   instance defaults were folded into the organization's policy.
 * @returns The inheritance card.
 */
export function InheritanceCard({
  settings,
}: {
  settings: PolicySettings;
  instanceLink?: boolean;
}) {
  const organizationId = useCurrentOrganization()?.id;
  const teams = useQuery({
    queryKey: adminMemberKeys.teams(organizationId ?? ''),
    queryFn: ({ signal }) => adminMembersApi.teams(organizationId ?? '', signal),
    enabled: organizationId !== undefined,
  });
  return (
    <section
      aria-labelledby="inheritance-title"
      className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-panel p-4"
    >
      <h3 id="inheritance-title" className="m-0 flex items-center gap-2 text-ui font-semibold">
        <Icon name="shield" size={14} className="text-ink-2" />
        Inheritance
        <span className="font-normal text-ink-3">Organization → Teams → Projects</span>
      </h3>
      <Layer title="Organization" link="/settings/organization/policies" policy={settings.policy} />
      <TeamLayer
        teams={teams.data?.teams}
        approvals={settings.policy.teamApprovalsToMerge ?? {}}
        organization={settings.policy.approvalsToMerge ?? 0}
      />
      <p className="m-0 text-meta text-ink-3">
        A team or a project can tighten the organization’s policy, never loosen it. A team’s
        approvals to merge apply to the projects it is granted on, and a project can ask for more in
        its settings.
      </p>
    </section>
  );
}

/**
 * The team layer: each team's approvals to merge, the ones that ask for
 * more than the organization highlighted.
 *
 * @param props - The organization's teams (undefined while loading), their
 *   numbers, and the organization's effective number.
 * @returns The layer, or nothing when no team sets a number.
 */
function TeamLayer({
  teams,
  approvals,
  organization,
}: {
  teams: readonly TeamIdentity[] | undefined;
  approvals: Readonly<Record<string, number>>;
  organization: number;
}) {
  const rows = (teams ?? []).filter((team) => approvals[team.id] !== undefined);
  if (rows.length === 0) return null;
  return (
    <>
      <p className="m-0 flex items-center justify-center gap-1 text-meta text-ink-3">
        tightens
        <Icon name="arrow-down" size={12} />
      </p>
      <div className="rounded-control border border-line p-3">
        <span className="block font-medium text-ink">Teams</span>
        <dl className="m-0 mt-1.5 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1">
          {rows.map((team) => {
            // A team never loosens: below the organization, the organization's number applies.
            const value = Math.max(approvals[team.id] ?? 0, organization);
            return (
              <div key={team.id} className="contents">
                <dt className="clip text-ink-2">{team.name} · Approvals to merge</dt>
                <dd
                  className={cx(
                    'm-0 text-right',
                    value > organization ? 'text-orange' : 'text-ink-2',
                  )}
                >
                  {value}
                </dd>
              </div>
            );
          })}
        </dl>
      </div>
    </>
  );
}

function Layer({
  title,
  link,
  policy,
}: {
  title: string;
  link: '/settings/organization/policies';
  policy: OrganizationPolicy;
}) {
  return (
    <Link
      to={link}
      className="block rounded-control border border-blue/70 p-3 text-ink no-underline hover:bg-hover"
    >
      <span className="block font-medium text-ink">{title}</span>
      <dl className="m-0 mt-1.5 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1">
        {LINES.map((line) => (
          <div key={line.label} className="contents">
            <dt className="text-ink-2">{line.label}</dt>
            <dd className="m-0 text-right text-ink-2">{line.value(policy)}</dd>
          </div>
        ))}
      </dl>
    </Link>
  );
}
