import {
  assignableRoles,
  CreateInvitationRequestSchema,
  DEFAULT_INVITATION_TTL_HOURS,
  MAX_INVITATION_TTL_HOURS,
  mayRevokeInvitation,
  type AuthorizationActor,
  type Invitation,
  type OrganizationRole,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { FieldMessage } from '../project-settings/layout';
import { actionReason, organizationKeys, roleLabels } from './access';
import { organizationErrorText, organizationsApi } from './api';
import { OrganizationListState, OrganizationSelect } from './fields';
import type { OrganizationSettingsProps } from './OrganizationSettings';

/**
 * Creates, lists and revokes invitations for the selected organization.
 *
 * @param props - The current organization and actor.
 * @returns The invitation management page.
 */
export function Invitations({ organization, actor }: OrganizationSettingsProps) {
  const { id } = organization;
  const readReason = actionReason(actor, 'invitations.read');
  const writeReason = actionReason(actor, 'invitations.manage');
  const client = useQueryClient();
  const queryKey = organizationKeys.invitations(id);
  const invitations = useQuery({
    queryKey,
    queryFn: ({ signal }) => organizationsApi.invitations(id, signal),
    enabled: readReason === null,
    refetchInterval: 30_000,
  });
  const [revoking, setRevoking] = useState<Invitation | null>(null);
  const [notice, setNotice] = useState('');
  const [revokedId, setRevokedId] = useState<string | null>(null);
  const revoke = useMutation({
    mutationFn: (invitation: Invitation) => organizationsApi.revoke(id, invitation.id),
    onSuccess: (_result, invitation) => {
      setRevokedId(invitation.id);
      setNotice('Invitation revoked.');
      setRevoking(null);
      void client.invalidateQueries({ queryKey });
    },
    onError: () => {
      void client.invalidateQueries({ queryKey });
    },
  });
  return (
    <>
      {readReason !== null ? (
        <FieldMessage tone="note">{readReason}</FieldMessage>
      ) : (
        <>
          {writeReason === null && (
            <InvitationForm
              organizationId={id}
              actor={actor}
              invitations={invitations.data ?? []}
              revokedId={revokedId}
            />
          )}
          {invitations.data === undefined ? (
            <OrganizationListState
              label="invitations"
              error={invitations.error}
              retry={() => {
                void invitations.refetch();
              }}
            />
          ) : invitations.data.length === 0 ? (
            <p className="m-0 text-ink-3">No invitations yet.</p>
          ) : (
            <ul aria-label="Invitations" className="m-0 list-none p-0">
              {invitations.data.map((invitation) => {
                const canRevoke =
                  writeReason === null && mayRevokeInvitation(actor, invitation.role);
                return (
                  <li
                    key={invitation.id}
                    className="flex min-h-14 flex-wrap items-center gap-x-4 gap-y-2 border-b border-line py-2.5"
                  >
                    <div className="min-w-0 flex-1 basis-44 [overflow-wrap:anywhere]">
                      <div className="font-medium">{invitation.email}</div>
                      <div className="text-secondary text-ink-3">
                        {roleLabels[invitation.role]} ·{' '}
                        <span className="capitalize">{invitation.status}</span> · Expires{' '}
                        <time dateTime={invitation.expiresAt}>
                          {new Date(invitation.expiresAt).toLocaleString()}
                        </time>
                      </div>
                    </div>
                    {invitation.status === 'pending' && canRevoke && (
                      <Button
                        touchTarget
                        aria-label={`Revoke invitation for ${invitation.email}`}
                        onClick={() => {
                          revoke.reset();
                          setNotice('');
                          setRevoking(invitation);
                        }}
                      >
                        Revoke
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
      <p role="status" className="sr-only">
        {notice}
      </p>
      <ConfirmDialog
        open={revoking !== null && writeReason === null}
        title={`Revoke invitation for ${revoking?.email ?? 'this email'}?`}
        description="The invitee will need a new link to join the organization."
        confirmLabel="Revoke invitation"
        destructive
        pendingLabel="Revoking…"
        pending={revoke.isPending}
        error={revoke.isError ? new Error(organizationErrorText(revoke.error)) : null}
        onConfirm={() => {
          if (revoking !== null) revoke.mutate(revoking);
        }}
        onClose={() => {
          setRevoking(null);
        }}
      />
    </>
  );
}

/** Props of {@link InvitationForm}. */
export interface InvitationFormProps {
  organizationId: string;
  actor: AuthorizationActor;
  /** The invitations already listed, to warn before replacing a pending one. */
  invitations: readonly Invitation[];
  /** Prefilled email, to resend an invitation. */
  initialEmail?: string;
  /** Prefilled role, to resend an invitation. */
  initialRole?: OrganizationRole;
  /** An invitation just revoked: its link is hidden if shown. */
  revokedId?: string | null;
  /** Called by Done after a link was shown; without it, Done clears the form. */
  onDone?: () => void;
  /** Called by Cancel before a link is shown; without it, no Cancel is drawn. */
  onCancel?: () => void;
  /** Told when creation starts and settles, so a dialog can stay open meanwhile. */
  onPendingChange?: (pending: boolean) => void;
}

/**
 * Creates an invitation and shows its link once.
 *
 * @param props - Organization, actor, the listed invitations and optional prefill.
 * @returns The invitation form, then the new link.
 */
export function InvitationForm({
  organizationId: id,
  actor,
  invitations,
  initialEmail = '',
  initialRole = 'member',
  revokedId = null,
  onDone,
  onCancel,
  onPendingChange,
}: InvitationFormProps) {
  const client = useQueryClient();
  const queryKey = organizationKeys.invitations(id);
  const roles = assignableRoles(actor);
  const [email, setEmail] = useState(initialEmail);
  const [role, setRole] = useState<OrganizationRole>(initialRole);
  const [expiry, setExpiry] = useState(String(DEFAULT_INVITATION_TTL_HOURS));
  const [created, setLink] = useState<{ id: string; url: string } | null>(null);
  // A link revoked from the list stops showing.
  const link = created !== null && created.id === revokedId ? null : created;
  const [copied, setCopied] = useState('');
  const linkField = useRef<HTMLInputElement>(null);
  const emailField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (link !== null) linkField.current?.focus();
  }, [link]);
  const validRole = roles.includes(role) ? role : roles[0];
  const pending = invitations.find(
    (invitation) =>
      invitation.email === email.trim().toLowerCase() && invitation.status === 'pending',
  );
  const replacementBlocked = pending !== undefined && !mayRevokeInvitation(actor, pending.role);
  const create = useMutation({
    mutationFn: async () => {
      const body = CreateInvitationRequestSchema.parse({
        email,
        role: validRole,
        expiresInHours: Number(expiry),
      });
      const created = await organizationsApi.invite(id, body);
      setLink({ id: created.id, url: created.url });
    },
    onMutate: () => {
      onPendingChange?.(true);
    },
    onSettled: () => {
      onPendingChange?.(false);
    },
    onSuccess: () => {
      setEmail('');
      void client.invalidateQueries({ queryKey });
    },
    onError: () => {
      void client.invalidateQueries({ queryKey });
    },
  });
  const copy = async () => {
    if (link === null) return;
    try {
      await navigator.clipboard.writeText(link.url);
      setCopied('Invitation link copied.');
    } catch {
      linkField.current?.focus();
      linkField.current?.select();
      setCopied('Copy the selected link using your device.');
    }
  };

  return (
    <>
      {link === null && (
        <form
          className="flex flex-col gap-3 rounded-card border border-line bg-white/2 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (replacementBlocked || create.isPending) return;
            setCopied('');
            create.mutate();
          }}
        >
          <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)] items-end gap-3 mobile:grid-cols-1">
            <TextField
              label="Email"
              ref={emailField}
              type="email"
              required
              maxLength={320}
              value={email}
              className="mobile:[&_input]:h-11"
              onChange={(event) => {
                setEmail(event.target.value);
              }}
            />
            <OrganizationSelect
              label="Role"
              value={validRole}
              onChange={(event) => {
                const next = roles.find((option) => option === event.target.value);
                if (next !== undefined) setRole(next);
              }}
            >
              {roles.map((option) => (
                <option key={option} value={option}>
                  {roleLabels[option]}
                </option>
              ))}
            </OrganizationSelect>
            <TextField
              label="Expires in (hours)"
              type="number"
              required
              min={1}
              step={1}
              max={MAX_INVITATION_TTL_HOURS}
              value={expiry}
              className="mobile:[&_input]:h-11"
              onChange={(event) => {
                setExpiry(event.target.value);
              }}
            />
          </div>
          {pending !== undefined && (
            <FieldMessage tone="note">
              {replacementBlocked
                ? 'Only an owner or instance administrator can replace this owner invitation.'
                : 'Creating this invitation will revoke the previous pending link for this email.'}
            </FieldMessage>
          )}
          {create.isError && <FieldMessage>{organizationErrorText(create.error)}</FieldMessage>}
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              variant="primary"
              touchTarget
              disabled={create.isPending || replacementBlocked}
            >
              {create.isPending ? 'Creating…' : 'Create invitation'}
            </Button>
            {onCancel !== undefined && (
              <Button
                variant="secondary"
                touchTarget
                disabled={create.isPending}
                onClick={onCancel}
              >
                Cancel
              </Button>
            )}
          </div>
        </form>
      )}
      {link !== null && (
        <section
          aria-label="New invitation link"
          className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4"
        >
          <p role="status" className="m-0 text-ink-2">
            Share this link with the invitee. It is shown only once.
          </p>
          <TextField label="Invitation link" readOnly value={link.url} ref={linkField} />
          <div className="flex flex-wrap gap-2">
            <Button
              touchTarget
              onClick={() => {
                void copy();
              }}
            >
              Copy link
            </Button>
            <Button
              touchTarget
              onClick={() => {
                setLink(null);
                setCopied('');
                if (onDone !== undefined) onDone();
                else requestAnimationFrame(() => emailField.current?.focus());
              }}
            >
              Done
            </Button>
          </div>
          <p role="status" className="m-0 text-secondary text-ink-3">
            {copied}
          </p>
        </section>
      )}
    </>
  );
}
