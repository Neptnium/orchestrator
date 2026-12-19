import type { Artifact, ArtifactPublication, ArtifactPublicationAudience } from '@app/protocol';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';
import { TextField } from '../../ui/TextField';
import {
  createPublication,
  publicationUrl,
  rotatePublication,
  updatePublication,
} from './publications-api';

/** Whether a link's first credential, settings, or replacement credential is needed. */
export type PublicationDialogMode =
  { kind: 'publish' } | { kind: 'edit' | 'rotate'; publication: ArtifactPublication };

function localExpiry(value: string | null) {
  if (value === null) return '';
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/**
 * Edits publication settings or shows a newly issued URL once.
 * @param props - Artifact, requested operation, policy and completion callbacks.
 * @returns Publication dialog.
 */
export function PublicationDialog({
  artifact,
  mode,
  allowAnonymous,
  onClose,
  onChanged,
}: {
  artifact: Artifact;
  mode: PublicationDialogMode;
  allowAnonymous: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const existing = mode.kind === 'publish' ? undefined : mode.publication;
  const [audience, setAudience] = useState<ArtifactPublicationAudience>(
    existing?.audience ?? 'organization',
  );
  const initialExpiry = localExpiry(existing?.expiresAt ?? null);
  const [expiry, setExpiry] = useState(initialExpiry);
  const [link, setLink] = useState<string>();
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);

  const save = useMutation({
    gcTime: 0,
    mutationFn: async () => {
      if (mode.kind === 'rotate') return rotatePublication(artifact.sessionId, mode.publication.id);
      const expiryChanged = expiry !== initialExpiry;
      const expiresAt = expiryChanged && expiry !== '' ? new Date(expiry).toISOString() : null;
      if (mode.kind === 'edit') {
        await updatePublication(artifact.sessionId, mode.publication.id, {
          audience,
          ...(expiryChanged ? { expiresAt } : {}),
        });
        return null;
      }
      return createPublication(artifact.sessionId, artifact.id, { audience, expiresAt });
    },
    onSuccess: (issued) => {
      onChanged();
      if (issued === null) onClose();
      else setLink(publicationUrl(issued.token));
    },
  });
  const title =
    link !== undefined
      ? 'Copy publication link'
      : mode.kind === 'publish'
        ? 'Publish artifact'
        : mode.kind === 'edit'
          ? 'Edit publication'
          : 'Rotate link';

  return (
    <Modal
      open
      onClose={onClose}
      dismissible={!save.isPending}
      showCloseButton={false}
      title={title}
      className="max-w-[510px]"
    >
      {link !== undefined ? (
        <div className="grid gap-3">
          <p className="text-secondary text-ink-3">
            Copy this link before closing. You can rotate it to get a new link.
          </p>
          <TextField
            label="Publication link"
            value={link}
            readOnly
            onFocus={(event) => {
              event.currentTarget.select();
            }}
          />
          {copied && (
            <p role="status" className="text-secondary">
              Link copied.
            </p>
          )}
          {copyError && (
            <p role="alert" className="text-secondary">
              Couldn’t copy. Select the link to copy it manually.
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" touchTarget onClick={onClose}>
              Done
            </Button>
            <Button
              variant="primary"
              touchTarget
              onClick={() => {
                void Promise.resolve()
                  .then(() => navigator.clipboard.writeText(link))
                  .then(
                    () => {
                      setCopied(true);
                      setCopyError(false);
                    },
                    () => {
                      setCopyError(true);
                    },
                  );
              }}
            >
              Copy link
            </Button>
          </div>
        </div>
      ) : (
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!save.isPending) save.mutate();
          }}
        >
          {mode.kind === 'rotate' ? (
            <p className="text-secondary text-ink-3">
              The previous link stops working as soon as you rotate it.
            </p>
          ) : (
            <>
              <p className="text-secondary text-ink-3 [overflow-wrap:anywhere]">{artifact.name}</p>
              <fieldset className="grid gap-1">
                <legend className="mb-1 text-secondary font-medium text-ink-2">Audience</legend>
                <label className="flex min-h-10 items-center gap-2 text-secondary">
                  <input
                    type="radio"
                    name="audience"
                    checked={audience === 'organization'}
                    onChange={() => {
                      setAudience('organization');
                    }}
                  />
                  Organization members
                </label>
                <label className="flex min-h-10 items-center gap-2 text-secondary">
                  <input
                    type="radio"
                    name="audience"
                    checked={audience === 'anyone'}
                    disabled={!allowAnonymous}
                    onChange={() => {
                      setAudience('anyone');
                    }}
                  />
                  Anyone with the link
                </label>
                {!allowAnonymous && (
                  <p className="text-meta text-ink-3">
                    Organization policy blocks anonymous links.
                  </p>
                )}
              </fieldset>
              <TextField
                label="Expires (optional)"
                className="mobile:[&_input]:min-h-10"
                type="datetime-local"
                value={expiry}
                onChange={(event) => {
                  setExpiry(event.target.value);
                }}
              />
            </>
          )}
          {save.isError && (
            <p role="alert" className="text-secondary text-red">
              {errorMessage(save.error)}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" touchTarget onClick={onClose} disabled={save.isPending}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" touchTarget disabled={save.isPending}>
              {mode.kind === 'publish'
                ? 'Publish'
                : mode.kind === 'edit'
                  ? 'Save changes'
                  : 'Rotate link'}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
