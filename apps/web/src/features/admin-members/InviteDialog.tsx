import type { AuthorizationActor, Invitation, OrganizationRole } from '@app/protocol';
import { useState } from 'react';
import { Modal } from '../../ui/Modal';
import { InvitationForm } from '../organizations/Invitations';

/** What the Invite dialog opens with: empty, or an invitation to resend. */
export interface InviteDraft {
  email?: string;
  role?: OrganizationRole;
}

/**
 * The Invite dialog of the members page: the existing invitation flow, with
 * Cancel before the link is created and Done after it was shown once. It
 * cannot be dismissed while the request runs: the link is shown only once.
 *
 * @param props - The draft (null when closed), organization, caller and listed invitations.
 * @returns The dialog.
 */
export function InviteDialog({
  draft,
  organizationId,
  actor,
  invitations,
  onClose,
}: {
  draft: InviteDraft | null;
  organizationId: string;
  actor: AuthorizationActor;
  invitations: readonly Invitation[];
  onClose: () => void;
}) {
  const [pending, setPending] = useState(false);
  return (
    <Modal
      open={draft !== null}
      onClose={onClose}
      dismissible={!pending}
      title={draft?.email === undefined ? 'Invite people' : `Resend invitation to ${draft.email}`}
      className="w-[min(560px,100%-32px)]"
    >
      {draft !== null && (
        <div className="flex flex-col gap-3 [&_form]:border-0 [&_form]:bg-transparent [&_form]:p-0 [&_section]:border-0 [&_section]:bg-transparent [&_section]:p-0">
          {draft.email !== undefined && (
            <p className="m-0 text-secondary text-ink-2">
              A new link replaces the pending one, which stops working.
            </p>
          )}
          <InvitationForm
            key={`${draft.email ?? ''}:${draft.role ?? ''}`}
            organizationId={organizationId}
            actor={actor}
            invitations={invitations}
            initialEmail={draft.email}
            initialRole={draft.role}
            onDone={onClose}
            onCancel={onClose}
            onPendingChange={setPending}
          />
        </div>
      )}
    </Modal>
  );
}
