import { useState } from 'react';
import type { TopBarActionProps } from '../../shell/extensions';
import { focusWhenRendered } from '../../shell/focus-targets';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { useKillSwitch } from './api';
import { KILL_SWITCH_BANNER_ID } from './KillSwitchBanner';
import { KillSwitchDialog } from './KillSwitchDialog';

/** Id of the top bar's button, focused again when its dialog closes. */
const KILL_SWITCH_BUTTON_ID = 'kill-switch-button';

/**
 * The red "Kill switch" of the top bar (an icon button with its name on
 * phones), for the organization's owners and admins and the instance admin:
 * it opens {@link KillSwitchDialog}. Hidden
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
      {compact ? (
        // On phones: a quiet 44px icon button like the bell beside it, its
        // icon in the danger red, so the title keeps its room.
        <IconButton
          id={KILL_SWITCH_BUTTON_ID}
          icon="circle-x"
          label="Kill switch"
          iconSize={18}
          aria-haspopup="dialog"
          title="Stop every agent of the organization"
          className="size-11! rounded-[10px] text-red! hover:text-red!"
          onClick={() => {
            setOpen(true);
          }}
        />
      ) : (
        <Button
          id={KILL_SWITCH_BUTTON_ID}
          variant="destructive"
          icon="circle-x"
          aria-haspopup="dialog"
          title="Stop every agent of the organization"
          onClick={() => {
            setOpen(true);
          }}
        >
          Kill switch
        </Button>
      )}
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
