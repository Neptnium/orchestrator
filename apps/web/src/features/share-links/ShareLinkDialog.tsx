import {
  CreatedShareLinkSchema,
  SHARE_LINK_PAGE_PATH,
  ShareLinkRoleSchema,
  ShareLinkScopeSchema,
  shareLinksPath,
  type ShareLink,
  type ShareLinkResource,
  type ShareLinkRole,
  type ShareLinkScope,
  type ShareLinks,
} from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import { apiJson, apiVoid, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';
import { SettingsRow } from '../../ui/SettingsRow';
import { TextField } from '../../ui/TextField';
import { sessionKeys } from '../session/queries';
import { ShareLinkList } from './ShareLinkList';

const selectClass =
  'max-w-full min-h-8 rounded-control border border-line bg-panel px-2 text-ui mobile:min-h-10';

/**
 * Creates links and manages active ones for a project or a session.
 * @param props - Resource, manager's snapshot and dismiss action.
 * @returns The dialog.
 */
export function ShareLinkDialog({
  resource,
  sharing,
  close,
}: {
  resource: ShareLinkResource;
  sharing: ShareLinks;
  close: () => void;
}) {
  const path = shareLinksPath(resource);
  const client = useQueryClient();
  const [role, setRole] = useState<ShareLinkRole>('watch');
  const [scope, setScope] = useState<ShareLinkScope>('organization');
  const [expiry, setExpiry] = useState('168');
  const [confirmation, setConfirmation] = useState<ShareLink | null>(null);
  const [copyStatus, setCopyStatus] = useState('');
  const createButton = useRef<HTMLButtonElement>(null);
  const focusCancel = useCallback((button: HTMLButtonElement | null) => {
    button?.focus();
  }, []);
  const copyField = useRef<HTMLInputElement>(null);
  const invalidate = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['share-links', path] }),
      ...(resource.kind === 'session'
        ? [client.invalidateQueries({ queryKey: sessionKeys.session(resource.resourceId) })]
        : []),
    ]);
  };
  const create = useMutation({
    gcTime: 0,
    mutationFn: () =>
      apiJson('POST', path, CreatedShareLinkSchema, {
        role,
        scope,
        expiresInHours: expiry === '' ? null : Number(expiry),
      }),
    onSuccess: invalidate,
  });
  const revoke = useMutation({
    mutationFn: (id: string) => apiVoid('DELETE', `${path}/${id}`),
    onSuccess: async () => {
      if (create.data?.id === confirmation?.id) {
        create.reset();
        setCopyStatus('');
      }
      await invalidate();
      setConfirmation(null);
      requestAnimationFrame(() => createButton.current?.focus());
    },
  });
  const createdUrl =
    create.data === undefined
      ? null
      : new URL(`${SHARE_LINK_PAGE_PATH}#${create.data.token}`, window.location.origin).href;
  const copy = async () => {
    if (createdUrl === null) return;
    try {
      await navigator.clipboard.writeText(createdUrl);
      setCopyStatus('Link copied');
    } catch {
      copyField.current?.focus();
      copyField.current?.select();
      setCopyStatus('Copy the selected link to share it.');
    }
  };
  const cancelRevoke = () => {
    const id = confirmation?.id;
    setConfirmation(null);
    requestAnimationFrame(() => {
      if (id === undefined) return;
      document.querySelector<HTMLElement>(`[data-link-id="${id}"]`)?.focus();
    });
  };
  const pending = create.isPending || revoke.isPending;
  return (
    <Modal
      open
      title={confirmation === null ? 'Share link' : 'Revoke share link?'}
      onClose={confirmation === null ? close : cancelRevoke}
      className="w-[min(480px,100%)]"
      dismissible={!pending}
      showCloseButton={false}
    >
      {confirmation === null ? (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col">
            <SettingsRow
              label="Access"
              description={
                resource.kind === 'session'
                  ? undefined
                  : 'Organization members with the Member role or higher can start sessions. Write access applies to sessions people own.'
              }
              control={({ labelId, descriptionId }) => (
                <select
                  aria-labelledby={labelId}
                  aria-describedby={descriptionId}
                  className={selectClass}
                  disabled={pending}
                  value={role}
                  onChange={(event) => {
                    setRole(ShareLinkRoleSchema.parse(event.currentTarget.value));
                  }}
                >
                  <option value="watch">Watch</option>
                  {sharing.canCreateWrite && <option value="write">Write</option>}
                </select>
              )}
            />
            <SettingsRow
              label="Who can join"
              control={({ labelId }) => (
                <select
                  aria-labelledby={labelId}
                  className={selectClass}
                  disabled={pending}
                  value={scope}
                  onChange={(event) => {
                    setScope(ShareLinkScopeSchema.parse(event.currentTarget.value));
                  }}
                >
                  <option value="organization">Organization members</option>
                  <option value="instance">Any signed-in account</option>
                </select>
              )}
            />
            <SettingsRow
              label="Expiry"
              control={({ labelId }) => (
                <select
                  aria-labelledby={labelId}
                  className={selectClass}
                  disabled={pending}
                  value={expiry}
                  onChange={(event) => {
                    setExpiry(event.currentTarget.value);
                  }}
                >
                  <option value="24">1 day</option>
                  <option value="168">7 days</option>
                  <option value="720">30 days</option>
                  <option value="">No expiry</option>
                </select>
              )}
            />
          </div>
          {createdUrl !== null && (
            <div className="flex flex-col gap-1">
              <div className="flex items-end gap-2">
                <TextField
                  ref={copyField}
                  label="New link"
                  readOnly
                  className="min-w-0 flex-1"
                  value={createdUrl}
                />
                <Button
                  touchTarget
                  variant="secondary"
                  onClick={() => {
                    void copy();
                  }}
                >
                  Copy link
                </Button>
              </div>
              <p role="status" className="m-0 text-secondary text-ink-3">
                {copyStatus || 'Copy this link before closing the dialog.'}
              </p>
            </div>
          )}
          {create.isError && (
            <p role="alert" className="m-0 text-secondary text-red">
              {errorMessage(create.error)}
            </p>
          )}
          <ShareLinkList
            links={sharing.links}
            onRevoke={(link) => {
              revoke.reset();
              setConfirmation(link);
            }}
          />
          <div className="flex justify-end gap-2">
            <Button touchTarget variant="secondary" disabled={pending} onClick={close}>
              Cancel
            </Button>
            <Button
              ref={createButton}
              touchTarget
              variant="primary"
              disabled={pending || (role === 'write' && !sharing.canCreateWrite)}
              onClick={() => {
                setCopyStatus('');
                create.mutate();
              }}
            >
              {create.isPending ? 'Creating…' : 'Create link'}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <p className="m-0 text-ui">
            People who joined through this link lose the access it granted. The link can no longer
            be used.
          </p>
          {revoke.isError && (
            <p role="alert" className="m-0 text-secondary text-red">
              {errorMessage(revoke.error)}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button
              ref={focusCancel}
              touchTarget
              variant="secondary"
              disabled={pending}
              onClick={cancelRevoke}
            >
              Cancel
            </Button>
            <Button
              touchTarget
              variant="destructive"
              disabled={pending}
              onClick={() => {
                revoke.mutate(confirmation.id);
              }}
            >
              {revoke.isPending ? 'Revoking…' : 'Revoke link'}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
