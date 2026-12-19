import { useState } from 'react';
import type { TopBarActionProps } from '../../shell/extensions';
import { focusWhenRendered } from '../../shell/focus-targets';
import { Button } from '../../ui/Button';
import { useKillSwitch } from './api';
import { KILL_SWITCH_BANNER_ID } from './KillSwitchBanner';
import { KillSwitchDialog } from './KillSwitchDialog';

/** Id of the top bar's button, focused again when its dialog closes. */
const KILL_SWITCH_BUTTON_ID = 'kill-switch-button';

/**
 * The red "Kill switch" of the top bar, for the organization's owners and
 * admins and the instance admin: it opens {@link KillSwitchDialog}. Hidden
 * while the switch is on (the banner then offers "Resume agents") and on the
 * phone session header, which only keeps its panel action.
 *
 * @param props - Shell page and viewport.
 * @returns The button and its dialog, or nothing.
 */
export function KillSwitchButton({ page, compact }: TopBarActionProps) {
  const { organization, state, canManage, failed } = useKillSwitch();
  const [open, setOpen] = useState(false);
  if (organization === null || !canManage) return null;
  // While loading, nothing; when the read failed, an emergency control stays available.
  if (state === undefined && !failed) return null;
  if (state?.engaged === true && !open) return null;
  if (compact && page.kind === 'session') return null;
  return (
    <>
      <Button
        id={KILL_SWITCH_BUTTON_ID}
        variant="destructive"
        icon="circle-x"
        aria-haspopup="dialog"
        aria-label={compact ? 'Kill switch' : undefined}
        title="Stop every agent of the organization"
        className={compact ? 'size-11! justify-center rounded-[10px] px-0!' : undefined}
        onClick={() => {
          setOpen(true);
        }}
      >
        {compact ? null : 'Kill switch'}
      </Button>
      <KillSwitchDialog
        open={open}
        organization={organization}
        onClose={(engaged) => {
          setOpen(false);
          focusWhenRendered(engaged ? KILL_SWITCH_BANNER_ID : KILL_SWITCH_BUTTON_ID);
        }}
      />
    </>
  );
}
