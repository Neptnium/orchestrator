import type { CurrentOrganization, KillSwitchState } from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { formatDateTime } from '../../lib/format';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { Spinner } from '../../ui/Spinner';
import { ConfirmDialog } from '../session/ConfirmDialog';
import { killSwitchApi, killSwitchKeys, useKillSwitch } from './api';

/** Id of the banner, focused after an admin engages the switch. */
export const KILL_SWITCH_BANNER_ID = 'kill-switch-banner';

/** Props of {@link KillSwitchBannerView}. */
export interface KillSwitchBannerViewProps {
  /** Organization whose agents are stopped. */
  organization: CurrentOrganization;
  /** Its engaged switch. */
  state: KillSwitchState & { engaged: true };
  /** Whether the account may lift it. */
  canManage: boolean;
  /** True in the phone layout. */
  compact: boolean;
}

/**
 * The banner of an engaged kill switch: who stopped the agents and when,
 * the reason, and for admins "Resume agents" behind a confirmation. It
 * cannot be dismissed; it goes when an admin lifts the switch.
 *
 * @param props - Organization, switch, rights and viewport.
 * @returns The banner.
 */
export function KillSwitchBannerView({
  organization,
  state,
  canManage,
  compact,
}: KillSwitchBannerViewProps) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const lift = useMutation({
    mutationFn: () => killSwitchApi.lift(organization.id),
    onSuccess: (next) => {
      queryClient.setQueryData(killSwitchKeys.state(organization.id), next);
      setConfirming(false);
    },
  });
  const since = state.engagedAt === null ? '' : ` since ${formatDateTime(state.engagedAt)}`;
  return (
    <section
      id={KILL_SWITCH_BANNER_ID}
      tabIndex={-1}
      aria-label="Agents stopped"
      className={cx(
        'flex flex-none flex-wrap items-center gap-x-3 gap-y-2 border border-red/40 bg-red/12 text-ink outline-none focus-visible:ring-2 focus-visible:ring-red',
        compact ? 'mx-2 mt-2 rounded-card px-3 py-2.5' : 'mx-3 mb-2 rounded-card px-4 py-2.5',
      )}
    >
      <Icon name="circle-x" size={16} className="mt-0.5 flex-none self-start text-red" />
      <div role="status" className="min-w-0 flex-1">
        <p className="m-0 text-ui font-medium break-words">
          All agents are stopped by {state.engagedBy?.name ?? 'an admin'}
          {since}
        </p>
        {state.reason !== null && (
          <p className="m-0 text-secondary break-words text-ink-2">{state.reason}</p>
        )}
        {state.settling && (
          <p className="m-0 flex items-center gap-1.5 text-secondary text-ink-3">
            <Spinner size={12} />
            Stopping running work…
          </p>
        )}
      </div>
      {canManage && (
        <Button
          touchTarget
          variant="secondary"
          icon="play"
          className={compact ? 'w-full justify-center' : undefined}
          onClick={() => {
            setConfirming(true);
          }}
        >
          Resume agents
        </Button>
      )}
      <ConfirmDialog
        open={confirming}
        title="Resume agents?"
        description="New turns, sessions, automation runs and sandbox wakes are allowed again. Nothing restarts on its own: people resume their sessions, and queued prompts start when their sandbox wakes."
        confirmLabel="Resume agents"
        pendingLabel="Resuming…"
        pending={lift.isPending}
        error={lift.isError ? lift.error : null}
        onConfirm={() => {
          lift.mutate();
        }}
        onClose={() => {
          lift.reset();
          setConfirming(false);
        }}
      />
    </section>
  );
}

/**
 * The kill switch banner of the current organization, shown to every member
 * while the switch is on, on every page.
 *
 * @param props - Whether the banner is in the phone layout.
 * @returns The banner, or nothing while agents may run.
 */
export function KillSwitchBanner({ compact }: { compact: boolean }) {
  const { organization, state, canManage } = useKillSwitch();
  if (organization === null || state?.engaged !== true) return null;
  return (
    <KillSwitchBannerView
      organization={organization}
      state={{ ...state, engaged: true }}
      canManage={canManage}
      compact={compact}
    />
  );
}
