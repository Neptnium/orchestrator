import { ShareLinksSchema, shareLinksPath, type ShareLinkResource } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { ShareLinkDialog } from './ShareLinkDialog';

/**
 * Displays access via links and opens link management for eligible readers.
 * @param props - Target project or session.
 * @returns The resource's link access controls and people.
 */
export function ShareLinkAccess({ resource }: { resource: ShareLinkResource }) {
  const [open, setOpen] = useState(false);
  const path = shareLinksPath(resource);
  const sharing = useQuery({
    queryKey: ['share-links', path],
    queryFn: ({ signal }) => apiJson('GET', path, ShareLinksSchema, undefined, signal),
    refetchInterval: open ? 15_000 : false,
  });
  if (sharing.data === undefined) {
    return sharing.isError ? (
      <p role="alert" className="m-0 text-secondary text-red">
        {errorMessage(sharing.error)}
      </p>
    ) : (
      <Spinner label="Loading share links" />
    );
  }
  return (
    <>
      {sharing.data.via.length > 0 && (
        <p className="m-0 text-secondary text-ink-3">Access via link</p>
      )}
      {sharing.data.members.length > 0 && (
        <ul
          aria-label="People with access via link"
          className="m-0 list-none divide-y divide-line rounded-card border border-line p-0"
        >
          {sharing.data.members.map(({ id, name, role }) => (
            <li key={id} className="flex min-h-10 items-center gap-2 px-2.5">
              <span className="min-w-0 flex-1 break-words text-ui">{name}</span>
              <span className="shrink-0 text-meta text-ink-3">
                {role === 'write' ? 'Write' : 'Watch'} via link
              </span>
            </li>
          ))}
        </ul>
      )}
      {sharing.data.canManage && (
        <Button
          className="self-start"
          touchTarget
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => {
            setOpen(true);
            void sharing.refetch();
          }}
        >
          Share link
        </Button>
      )}
      {open && sharing.data.canManage && (
        <ShareLinkDialog
          resource={resource}
          sharing={sharing.data}
          close={() => {
            setOpen(false);
          }}
        />
      )}
    </>
  );
}
