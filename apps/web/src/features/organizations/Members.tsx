import {
  ORGANIZATION_ROLES,
  mayChangeRole,
  wouldLeaveNoOwner,
  type OrganizationMember,
  type OrganizationRole,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Button } from '../../ui/Button';
import { meQuery } from '../auth/queries';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { FieldMessage } from '../project-settings/layout';
import { actionReason, organizationKeys, roleLabels, useAfterOrganizationExit } from './access';
import { organizationErrorText, organizationsApi } from './api';
import { OrganizationListState, OrganizationSelect } from './fields';
import type { OrganizationSettingsProps } from './OrganizationSettings';

type MemberChange = { member: OrganizationMember; role: OrganizationRole | null; leave?: boolean };
const lastOwner = 'Assign another owner first. Every organization must have at least one owner.';

/**
 * Lists members and applies role changes, removal and self-service leave.
 *
 * @param props - The current organization and actor.
 * @returns The member roster and management controls.
 */
export function Members({ organization, actor }: OrganizationSettingsProps) {
  const id = organization.id;
  const { data: me } = useQuery(meQuery());
  const client = useQueryClient();
  const afterExit = useAfterOrganizationExit();
  const queryKey = organizationKeys.members(id);
  const members = useQuery({
    queryKey,
    queryFn: ({ signal }) => organizationsApi.members(id, signal),
    refetchInterval: 30_000,
  });
  const [change, setChange] = useState<MemberChange | null>(null);
  const [notice, setNotice] = useState('');
  const ownerCount = members.data?.filter((member) => member.role === 'owner').length ?? 0;
  const update = useMutation({
    mutationFn: async ({ member, role, leave }: MemberChange) => {
      if (leave) await organizationsApi.leave(id);
      else if (role === null) await organizationsApi.removeMember(id, member.userId);
      else await organizationsApi.changeRole(id, member.userId, role);
    },
    onSuccess: async (_result, { member, role, leave }) => {
      if (leave) {
        await afterExit(id);
        return;
      }
      setChange(null);
      setNotice(role === null ? `${member.email} removed.` : `Role saved for ${member.email}.`);
      await Promise.all([
        client.invalidateQueries({ queryKey }),
        client.invalidateQueries({ queryKey: organizationKeys.list }),
      ]);
    },
    onError: () => {
      void client.invalidateQueries({ queryKey });
    },
  });

  return (
    <>
      <div>
        <h2 className="m-0 text-[20px]/7 font-semibold">Members</h2>
        <p className="m-0 mt-1.5 text-ink-2">
          Owners manage the organization. Admins manage members, invitations and project settings.
          Members work in sessions. Viewers can read project activity.
        </p>
      </div>
      {members.data === undefined ? (
        <OrganizationListState
          label="members"
          error={members.error}
          retry={() => {
            void members.refetch();
          }}
        />
      ) : (
        <>
          {members.data.length === 0 && <p className="m-0 text-ink-3">No members.</p>}
          <ul aria-label="Members" className="m-0 list-none p-0">
            {members.data.map((member) => {
              const own = member.userId === me?.id;
              const locked = wouldLeaveNoOwner(ownerCount, member.role, null);
              const roles = ORGANIZATION_ROLES.filter(
                (role) => role !== member.role && mayChangeRole(actor, member.role, role),
              );
              const canRemove = mayChangeRole(actor, member.role, null);
              return (
                <li
                  key={member.userId}
                  className="flex min-h-14 flex-wrap items-center gap-x-4 gap-y-2 border-b border-line py-2.5"
                >
                  <div className="min-w-0 flex-1 basis-44 [overflow-wrap:anywhere]">
                    <div className="font-medium">
                      {member.email}
                      {own && <span className="ml-1.5 text-meta text-ink-3">(you)</span>}
                    </div>
                    <div className="text-secondary text-ink-3">
                      {roleLabels[member.role]}
                      {locked && ' · Last owner'}
                    </div>
                  </div>
                  <MemberControls
                    member={member}
                    roles={roles}
                    own={own}
                    locked={locked}
                    canRemove={canRemove}
                    onChange={(next) => {
                      update.reset();
                      setNotice('');
                      setChange(next);
                    }}
                  />
                </li>
              );
            })}
          </ul>
        </>
      )}
      {actionReason(actor, 'members.manage') !== null && (
        <FieldMessage tone="note">{actionReason(actor, 'members.manage')}</FieldMessage>
      )}
      <p role="status" className="sr-only">
        {notice}
      </p>
      <ConfirmDialog
        open={change !== null}
        title={
          change?.leave
            ? `Leave ${organization.name}?`
            : change?.role == null
              ? `Remove ${change?.member.email ?? 'member'}?`
              : `Change role for ${change.member.email}?`
        }
        description={
          change?.leave
            ? 'You will lose access to this organization and its projects.'
            : change?.role == null
              ? 'This member will lose access to the organization and its projects.'
              : `The new role will be ${roleLabels[change.role]}.`
        }
        confirmLabel={
          change?.leave
            ? 'Leave organization'
            : change?.role == null
              ? 'Remove member'
              : 'Change role'
        }
        pendingLabel="Saving…"
        pending={update.isPending}
        destructive={change?.role == null}
        error={update.isError ? new Error(organizationErrorText(update.error)) : null}
        onConfirm={() => {
          if (change !== null) update.mutate(change);
        }}
        onClose={() => {
          setChange(null);
        }}
      />
    </>
  );
}

function MemberControls({
  member,
  roles,
  own,
  locked,
  canRemove,
  onChange,
}: {
  member: OrganizationMember;
  roles: OrganizationRole[];
  own: boolean;
  locked: boolean;
  canRemove: boolean;
  onChange: (change: MemberChange) => void;
}) {
  const reasonId = useId();
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {roles.length > 0 && (
        <OrganizationSelect
          label={`Role for ${member.email}`}
          hiddenLabel
          value={member.role}
          disabled={locked}
          aria-describedby={locked ? reasonId : undefined}
          onChange={(event) => {
            const role = roles.find((option) => option === event.target.value);
            if (role !== undefined) onChange({ member, role });
          }}
        >
          <option value={member.role}>{roleLabels[member.role]}</option>
          {roles.map((role) => (
            <option key={role} value={role}>
              {roleLabels[role]}
            </option>
          ))}
        </OrganizationSelect>
      )}
      {(own || canRemove) && (
        <Button
          touchTarget
          disabled={locked}
          aria-describedby={locked ? reasonId : undefined}
          aria-label={own ? 'Leave organization' : `Remove ${member.email}`}
          onClick={() => {
            onChange({ member, role: null, leave: own });
          }}
        >
          {own ? 'Leave organization' : 'Remove'}
        </Button>
      )}
      {locked && (
        <FieldMessage tone="note" id={reasonId} className="basis-full">
          {lastOwner}
        </FieldMessage>
      )}
    </div>
  );
}
