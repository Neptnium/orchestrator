import type { OrganizationPolicy, PolicySettings } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';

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
 * The policy layers that apply to the organization's projects, instance
 * first, read-only, with the lines a lower layer tightens highlighted.
 *
 * @param props - The policy settings and whether the caller may open the instance defaults.
 * @returns The inheritance card.
 */
export function InheritanceCard({
  settings,
  instanceLink,
}: {
  settings: PolicySettings;
  instanceLink: boolean;
}) {
  const changed = LINES.filter(
    (line) => line.value(settings.policy) !== line.value(settings.instanceDefaults),
  );
  return (
    <section
      aria-labelledby="inheritance-title"
      className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-panel p-4"
    >
      <h3 id="inheritance-title" className="m-0 flex items-center gap-2 text-ui font-semibold">
        <Icon name="shield" size={14} className="text-ink-2" />
        Inheritance
        <span className="font-normal text-ink-3">Instance → Organization</span>
      </h3>
      <Layer
        title="Instance defaults"
        link={instanceLink ? '/settings/policy-defaults' : null}
        policy={settings.instanceDefaults}
        tightened={[]}
      />
      <p className="m-0 flex items-center justify-center gap-1 text-meta text-ink-3">
        tightens
        <Icon name="arrow-down" size={12} />
      </p>
      <Layer
        title="Organization"
        link="/settings/organization/policies"
        policy={settings.policy}
        tightened={changed.map((line) => line.label)}
        highlight
      />
      <p className="m-0 text-meta text-ink-3">
        Organizations can tighten instance policy, never loosen it. Team and project layers are not
        available yet.
      </p>
    </section>
  );
}

function Layer({
  title,
  link,
  policy,
  tightened,
  highlight = false,
}: {
  title: string;
  link: '/settings/policy-defaults' | '/settings/organization/policies' | null;
  policy: OrganizationPolicy;
  tightened: readonly string[];
  highlight?: boolean;
}) {
  const body: ReactNode = (
    <>
      <span className="block font-medium text-ink">{title}</span>
      <dl className="m-0 mt-1.5 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1">
        {LINES.map((line) => (
          <div key={line.label} className="contents">
            <dt className="text-ink-2">{line.label}</dt>
            <dd
              className={cx(
                'm-0 text-right',
                tightened.includes(line.label) ? 'text-orange' : 'text-ink-2',
              )}
            >
              {line.value(policy)}
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
  const frame = cx(
    'block rounded-control border p-3 no-underline',
    highlight ? 'border-blue/70' : 'border-line',
  );
  return link === null ? (
    <div className={frame}>{body}</div>
  ) : (
    <Link to={link} className={cx(frame, 'text-ink hover:bg-hover')}>
      {body}
    </Link>
  );
}
