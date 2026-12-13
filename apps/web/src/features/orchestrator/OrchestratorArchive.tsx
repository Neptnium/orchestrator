import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { formatDateTime } from '../../lib/format';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';
import { fetchOrchestratorArchive } from './api';

/**
 * Opens the project's archive and links to the original conversation pages.
 * @param props - Project whose archive to open.
 * @returns The History button and its dialog.
 */
export function OrchestratorArchive({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const archive = useQuery({
    queryKey: ['orchestrator', 'archive', projectId],
    queryFn: () => fetchOrchestratorArchive(projectId),
    enabled: open,
    staleTime: 0,
  });
  return (
    <>
      <Button
        aria-haspopup="dialog"
        onClick={() => {
          setOpen(true);
        }}
      >
        History
      </Button>
      <Modal
        open={open}
        onClose={() => {
          setOpen(false);
        }}
        title="Archived conversations"
        className="max-w-[440px]"
      >
        {archive.isPending ? (
          <p role="status">Loading conversations…</p>
        ) : archive.isError ? (
          <p role="alert">{errorMessage(archive.error)}</p>
        ) : archive.data.length === 0 ? (
          <p>No archived conversations yet.</p>
        ) : (
          <ul className="m-0 list-none p-0">
            {archive.data.map(({ sessionId, archivedAt }) => (
              <li key={sessionId} className="py-2">
                <Link to="/sessions/$sessionId" params={{ sessionId }}>
                  <time dateTime={archivedAt}>{formatDateTime(archivedAt)}</time>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Modal>
    </>
  );
}
