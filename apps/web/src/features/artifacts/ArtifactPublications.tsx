import type { Artifact, ArtifactPublication } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { formatDateTime } from '../../lib/format';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';
import { meQuery } from '../auth/queries';
import { Loading } from '../automations/PageLayout';
import { PublicationDialog, type PublicationDialogMode } from './PublicationDialog';
import { fetchPublications, revokePublication, updatePublication } from './publications-api';

function PublicationRow({
  publication,
  canEdit,
  canRevoke,
  showDialog,
  confirm,
  onChanged,
}: {
  publication: ArtifactPublication;
  canEdit: boolean;
  canRevoke: boolean;
  showDialog: (mode: PublicationDialogMode) => void;
  confirm: () => void;
  onChanged: () => void;
}) {
  const advance = useMutation({
    mutationFn: (artifactId: string) =>
      updatePublication(publication.sessionId, publication.id, { artifactId }),
    onSuccess: onChanged,
  });
  const newer = publication.newerArtifactId;
  return (
    <li className="grid gap-2 rounded-card border border-line bg-surface px-3 py-2 text-secondary">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-medium">
          {publication.audience === 'anyone' ? 'Anyone with the link' : 'Organization'}
        </span>
        <span className="text-meta text-ink-3">Version {publication.version}</span>
        {publication.revokedAt !== null && <span className="text-meta text-ink-3">Revoked</span>}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-meta text-ink-3">
        <dt>Published by</dt>
        <dd className="[overflow-wrap:anywhere]">{publication.publisherName}</dd>
        <dt>Expires</dt>
        <dd>{publication.expiresAt === null ? 'Never' : formatDateTime(publication.expiresAt)}</dd>
        <dt>Views</dt>
        <dd>{publication.views}</dd>
        <dt>Last viewed</dt>
        <dd>
          {publication.lastViewedAt === null ? 'Never' : formatDateTime(publication.lastViewedAt)}
        </dd>
      </dl>
      {publication.revokedAt === null && (
        <div className="flex flex-wrap gap-1">
          {canEdit && (
            <>
              <Button
                size="sm"
                touchTarget
                onClick={() => {
                  showDialog({ kind: 'edit', publication });
                }}
              >
                Edit
              </Button>
              <Button
                size="sm"
                touchTarget
                onClick={() => {
                  showDialog({ kind: 'rotate', publication });
                }}
              >
                Rotate link
              </Button>
              {newer !== null && (
                <Button
                  size="sm"
                  touchTarget
                  disabled={advance.isPending}
                  onClick={() => {
                    advance.mutate(newer);
                  }}
                >
                  Publish new version
                </Button>
              )}
            </>
          )}
          {canRevoke && (
            <Button size="sm" touchTarget className="text-red" onClick={confirm}>
              Revoke
            </Button>
          )}
        </div>
      )}
      {advance.isError && (
        <p role="alert" className="text-red">
          {errorMessage(advance.error)}
        </p>
      )}
    </li>
  );
}

/**
 * Gives artifact readers with byte access the publication controls in a preview.
 * @param props - Artifact displayed in the preview.
 * @returns Publication disclosure, action and dialogs.
 */
export function ArtifactPublications({ artifact }: { artifact: Artifact }) {
  const [expanded, setExpanded] = useState(false);
  const [dialog, setDialog] = useState<PublicationDialogMode>();
  const [revokeId, setRevokeId] = useState<string>();
  const client = useQueryClient();
  const me = useQuery(meQuery());
  const queryKey = ['artifact-publications', artifact.sessionId] as const;
  const list = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchPublications(artifact.sessionId, signal),
    enabled: expanded || dialog !== undefined,
    retry: false,
  });
  function changed() {
    void client.invalidateQueries({ queryKey });
  }
  const revoke = useMutation({
    mutationFn: (id: string) => revokePublication(artifact.sessionId, id),
    onSuccess: () => {
      setRevokeId(undefined);
      changed();
    },
  });
  const rows = list.data?.publications.filter(({ name }) => name === artifact.name) ?? [];
  return (
    <section aria-label="Artifact publications" className="grid gap-2 border-t border-line pt-2">
      <div className="flex flex-wrap justify-between gap-2">
        <Button
          touchTarget
          aria-expanded={expanded}
          onClick={() => {
            setExpanded((open) => !open);
          }}
        >
          Publications
        </Button>
        <Button
          variant="secondary"
          touchTarget
          onClick={() => {
            setDialog({ kind: 'publish' });
          }}
        >
          Publish
        </Button>
      </div>
      {expanded &&
        (list.isPending ? (
          <Loading label="Loading publications" />
        ) : list.isError ? (
          <div className="text-secondary">
            <p role="alert">{errorMessage(list.error)}</p>
            <Button touchTarget onClick={() => void list.refetch()}>
              Retry
            </Button>
          </div>
        ) : rows.length === 0 ? (
          <p className="text-secondary text-ink-3">No publications yet.</p>
        ) : (
          <ul aria-label="Publication links" className="grid gap-2">
            {rows.map((publication) => {
              const owns = me.data?.id === publication.publisherId;
              return (
                <PublicationRow
                  key={publication.id}
                  publication={publication}
                  canEdit={owns}
                  canRevoke={owns || list.data.canRevokeAny}
                  showDialog={setDialog}
                  onChanged={changed}
                  confirm={() => {
                    revoke.reset();
                    setRevokeId(publication.id);
                  }}
                />
              );
            })}
          </ul>
        ))}
      {dialog && (
        <PublicationDialog
          artifact={artifact}
          mode={dialog}
          allowAnonymous={list.data?.allowAnonymous ?? false}
          onChanged={changed}
          onClose={() => {
            setDialog(undefined);
          }}
        />
      )}
      {revokeId && (
        <Modal
          open
          title="Revoke publication?"
          showCloseButton={false}
          dismissible={!revoke.isPending}
          className="max-w-[460px]"
          onClose={() => {
            setRevokeId(undefined);
          }}
        >
          <div className="grid gap-3">
            <p className="text-secondary">People with this link will lose access immediately.</p>
            {revoke.isError && (
              <p role="alert" className="text-secondary text-red">
                {errorMessage(revoke.error)}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="secondary"
                touchTarget
                disabled={revoke.isPending}
                onClick={() => {
                  setRevokeId(undefined);
                }}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                touchTarget
                disabled={revoke.isPending}
                onClick={() => {
                  revoke.mutate(revokeId);
                }}
              >
                Revoke link
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}
