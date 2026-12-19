import type { OrganizationMemberView, RemoveMemberResult } from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';
import { TextField } from '../../ui/TextField';
import { authKeys } from '../auth/queries';
import { organizationKeys } from '../organizations/access';
import { organizationError, organizationErrorText } from '../organizations/api';
import { FieldMessage } from '../project-settings/layout';
import { adminMemberKeys, adminMembersApi } from './api';
import { memberName } from './member-table-model';

/** Props of {@link RemoveMemberDialog}. */
export interface RemoveMemberDialogProps {
  organizationId: string;
  /** The member to remove, or null when closed. */
  member: OrganizationMemberView | null;
  /** Whether the caller removes themselves. */
  self: boolean;
  /** Owned projects the caller can see (the detail page), named as examples: the list may be partial. */
  ownedProjects?: readonly string[];
  onClose: () => void;
  /** Called after the removal, with what it did. */
  onRemoved: (member: OrganizationMemberView, result: RemoveMemberResult) => void;
}

/**
 * Confirms removing a member from the organization: states the
 * consequences and asks for the member's email or name.
 *
 * @param props - Organization, member, caller and callbacks.
 * @returns The dialog.
 */
export function RemoveMemberDialog({
  organizationId,
  member,
  self,
  ownedProjects,
  onClose,
  onRemoved,
}: RemoveMemberDialogProps) {
  const client = useQueryClient();
  const [typed, setTyped] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const remove = useMutation({
    mutationFn: (target: OrganizationMemberView) =>
      adminMembersApi.remove(organizationId, target.userId),
    onSuccess: async (result, target) => {
      setTyped('');
      onRemoved(target, result);
      await Promise.all([
        client.invalidateQueries({ queryKey: organizationKeys.members(organizationId) }),
        client.invalidateQueries({ queryKey: adminMemberKeys.teams(organizationId) }),
        client.invalidateQueries({
          queryKey: adminMemberKeys.detail(organizationId, target.userId),
        }),
        ...(self ? [client.invalidateQueries({ queryKey: authKeys.me })] : []),
      ]);
    },
  });
  if (member === null) return null;
  const name = memberName(member);
  const answer = typed.trim().toLowerCase();
  const matches = answer !== '' && (answer === member.email || answer === name.toLowerCase());
  const close = () => {
    setTyped('');
    remove.reset();
    onClose();
  };
  // The caller may not see every project the member owns (capped and access-filtered
  // list), while the removal moves them all: name the visible ones as examples only.
  const owned =
    ownedProjects === undefined || ownedProjects.length === 0
      ? 'Projects they own move to you.'
      : `Projects they own move to you, including ${ownedProjects.join(', ')}.`;
  return (
    <Modal
      open
      onClose={close}
      title={self ? 'Leave the organization?' : `Remove ${name} from the organization?`}
      dismissible={!remove.isPending}
      initialFocusRef={field}
      className="w-[min(520px,100%)]!"
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (matches && !remove.isPending) remove.mutate(member);
        }}
      >
        <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-ink-2">
          <li>
            {self
              ? 'Your account is deactivated: you can no longer sign in, and your personal API tokens stop working.'
              : 'Their account is deactivated: they can no longer sign in, and their personal API tokens stop working.'}
          </li>
          <li>
            {/* The removal stops every active session the account owns; runningSessions only counts the organization's projects. */}
            {self
              ? 'All your active sessions stop, personal ones included.'
              : 'All their active sessions stop, personal ones included.'}
            {member.runningSessions > 0 &&
              ` ${member.runningSessions} ${member.runningSessions === 1 ? 'is' : 'are'} running in the organization's projects now.`}
          </li>
          <li>{self ? 'Projects you own move to an owner.' : owned}</li>
          <li>
            Team memberships, project and session grants, and pending invitations sent are removed.
          </li>
          <li>Sessions, projects and personal agent accounts are kept.</li>
          <li>
            {member.scim
              ? 'Your identity provider (SCIM) can reactivate the account.'
              : 'It cannot be reactivated later: removal is final for now.'}
          </li>
        </ul>
        <TextField
          ref={field}
          label={`Type ${member.email} or ${name} to confirm`}
          value={typed}
          autoComplete="off"
          className="mobile:[&_input]:h-11"
          onChange={(event) => {
            setTyped(event.target.value);
          }}
        />
        {remove.isError && (
          <FieldMessage>
            {organizationError(remove.error)?.code === 'instance_admin_member'
              ? 'An instance administrator account cannot be removed.'
              : organizationErrorText(remove.error)}
          </FieldMessage>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" touchTarget disabled={remove.isPending} onClick={close}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="destructive"
            touchTarget
            disabled={!matches || remove.isPending}
          >
            {remove.isPending
              ? 'Removing…'
              : self
                ? 'Leave organization'
                : 'Remove from organization'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
