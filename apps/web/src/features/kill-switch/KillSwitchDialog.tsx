import {
  MAX_KILL_SWITCH_REASON_LENGTH,
  type CurrentOrganization,
  type KillSwitchImpact,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';
import { TextField } from '../../ui/TextField';
import { Textarea } from '../../ui/Textarea';
import { killSwitchApi, killSwitchKeys } from './api';

/** Props of {@link KillSwitchDialog}. */
export interface KillSwitchDialogProps {
  /** Whether it is shown. */
  open: boolean;
  /** Organization whose agents it stops. */
  organization: CurrentOrganization;
  /** Closes it: `engaged` is true after the switch was engaged, false after Cancel or Escape. */
  onClose: (engaged: boolean) => void;
}

/**
 * Plural helper for the impact line.
 * @param count - Number.
 * @param one - Singular noun.
 * @param many - Plural noun.
 * @returns "1 running turn", "3 running turns".
 */
function plural(count: number, one: string, many: string): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

/**
 * What engaging the switch stops, as one sentence.
 * @param impact - Current counts.
 * @returns The sentence.
 */
export function impactSentence(impact: KillSwitchImpact): string {
  return (
    `This interrupts ${plural(impact.runningTurns, 'running turn', 'running turns')}, ` +
    `suspends ${plural(impact.liveSandboxes, 'sandbox', 'sandboxes')} and pauses ` +
    `${plural(impact.activeAutomations, 'automation', 'automations')}.`
  );
}

/**
 * Confirmation of the kill switch: what it stops now (counted when it opens),
 * the organization's name to type, and an optional reason every member sees.
 * Focus starts on the name field; the red button stays disabled until the
 * name matches, so Enter never engages it by accident.
 *
 * @param props - Visibility, organization and close handler.
 * @returns The dialog.
 */
export function KillSwitchDialog({ open, organization, onClose }: KillSwitchDialogProps) {
  const queryClient = useQueryClient();
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState('');
  const [reason, setReason] = useState('');
  const impact = useQuery({
    queryKey: killSwitchKeys.impact(organization.id),
    queryFn: ({ signal }) => killSwitchApi.impact(organization.id, signal),
    enabled: open,
    staleTime: 0,
  });
  const engage = useMutation({
    mutationFn: () =>
      killSwitchApi.engage(organization.id, { confirmName: name, reason: reason.trim() }),
    onSuccess: (state) => {
      queryClient.setQueryData(killSwitchKeys.state(organization.id), state);
      close(true);
    },
  });
  const matches = name.trim() === organization.name.trim();
  const close = (engaged = false) => {
    setName('');
    setReason('');
    engage.reset();
    onClose(engaged);
  };
  return (
    <Modal
      open={open}
      onClose={() => {
        close();
      }}
      title="Stop all agents?"
      initialFocusRef={nameRef}
      className="max-w-[440px]"
      dismissible={!engage.isPending}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (matches && !engage.isPending) engage.mutate();
        }}
      >
        <p className="m-0 text-ink-2" aria-live="polite">
          {impact.isPending
            ? 'Counting running work…'
            : impact.isError
              ? 'Running work could not be counted. Every running turn and sandbox is stopped anyway.'
              : impactSentence(impact.data)}{' '}
          New turns, sessions, automation runs and sandbox wakes are refused until an admin resumes
          agents.
        </p>
        <TextField
          ref={nameRef}
          label={`Type ${organization.name} to confirm`}
          value={name}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
        <Textarea
          label="Reason (optional)"
          value={reason}
          rows={2}
          maxLength={MAX_KILL_SWITCH_REASON_LENGTH}
          placeholder="Shown to everyone in the organization"
          onChange={(event) => {
            setReason(event.target.value);
          }}
        />
        {engage.isError && (
          <p role="alert" className="m-0 text-secondary text-red">
            {errorMessage(engage.error)}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            touchTarget
            onClick={() => {
              close();
            }}
            disabled={engage.isPending}
            className="px-3.5"
          >
            Cancel
          </Button>
          <Button
            touchTarget
            type="submit"
            variant="destructive"
            icon="circle-x"
            disabled={!matches || engage.isPending}
          >
            {engage.isPending ? 'Stopping…' : 'Stop all agents'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
