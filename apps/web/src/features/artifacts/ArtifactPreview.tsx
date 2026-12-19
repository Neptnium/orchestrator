import type { CatalogArtifact } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Modal } from '../../ui/Modal';
import { artifactDownloadPath } from '../automations/api';
import { artifactIcon } from '../automations/format';
import { Loading } from '../automations/PageLayout';
import { formatBytes } from '../session/panels/files/file-kinds';

const EXCERPT_BYTES = 16 * 1024;
const MAX_GALLERY_THUMBNAIL_BYTES = 4 * 1024 * 1024;

async function readExcerpt(path: string, signal: AbortSignal) {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal });
  if (!response.ok) throw new Error('Artifact content is unavailable.');
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remaining = EXCERPT_BYTES;
  let excerpt = '';
  try {
    while (remaining > 0) {
      const chunk = await reader.read();
      if (chunk.done) break;
      excerpt += decoder.decode(chunk.value.subarray(0, remaining), { stream: true });
      remaining -= chunk.value.byteLength;
    }
  } finally {
    await reader.cancel();
  }
  return excerpt + decoder.decode();
}

function ArtifactExcerpt({ artifact }: { artifact: CatalogArtifact }) {
  const query = useQuery({
    queryKey: ['artifact-excerpt', artifact.id],
    queryFn: ({ signal }) => readExcerpt(artifactDownloadPath(artifact.id), signal),
    gcTime: 0,
    retry: false,
  });
  if (query.isPending) return <Loading label="Loading preview" />;
  if (query.isError) {
    return (
      <div className="p-4 text-secondary">
        <p role="alert">Couldn’t load the preview.</p>
        <Button onClick={() => void query.refetch()} touchTarget>
          Retry
        </Button>
      </div>
    );
  }
  return (
    <div className="w-full min-w-0">
      <pre className="mono m-0 max-h-[50svh] overflow-auto p-4 text-secondary whitespace-pre-wrap [overflow-wrap:anywhere]">
        {query.data || 'This file is empty.'}
      </pre>
      {artifact.size > EXCERPT_BYTES && (
        <p className="border-t border-line px-4 py-2 text-meta text-ink-3">
          Showing the first 16 KiB
        </p>
      )}
    </div>
  );
}

/**
 * Displays an image as an image subresource, with a file icon underneath while it loads.
 * @param props - Artifact, whether bytes are available, and whether this is a gallery thumbnail.
 * @returns The media or a file fallback.
 */
export function ArtifactImage({
  artifact,
  canDownload,
  thumbnail = false,
}: {
  artifact: CatalogArtifact;
  canDownload: boolean;
  thumbnail?: boolean;
}) {
  const [unavailable, setUnavailable] = useState(false);
  const canLoadImage =
    canDownload &&
    !unavailable &&
    artifact.mediaType.startsWith('image/') &&
    (!thumbnail || artifact.size <= MAX_GALLERY_THUMBNAIL_BYTES);
  return (
    <span className="relative grid h-full w-full place-items-center overflow-hidden">
      <span className="flex flex-col items-center gap-1 text-meta text-ink-3">
        <Icon name={artifactIcon(artifact.mediaType)} size={18} />
        {!thumbnail && formatBytes(artifact.size)}
        {unavailable && !thumbnail && <span role="status">Image preview unavailable.</span>}
      </span>
      {canLoadImage && (
        <img
          alt={thumbnail ? '' : artifact.name}
          src={artifactDownloadPath(artifact.id)}
          loading={thumbnail ? 'lazy' : 'eager'}
          decoding="async"
          onError={() => {
            setUnavailable(true);
          }}
          className="absolute inset-0 h-full w-full bg-surface object-contain"
        />
      )}
    </span>
  );
}

/**
 * Shows an accessible, dismissible preview of a catalog entry.
 * @param props - Selected artifact, current byte access, and close handler.
 * @returns The preview panel and its actions.
 */
export function ArtifactPreview({
  artifact,
  canDownload,
  onClose,
}: {
  artifact: CatalogArtifact;
  canDownload: boolean;
  onClose: () => void;
}) {
  const text =
    artifact.mediaType.startsWith('text/') ||
    ['application/json', 'application/xml', 'application/xhtml+xml'].includes(artifact.mediaType);
  return (
    <Modal
      open
      onClose={onClose}
      title={artifact.name}
      className="max-w-[840px] [&_h2]:min-w-0 [&_h2]:[overflow-wrap:anywhere]"
    >
      <p className="mb-3 text-secondary text-ink-3 [overflow-wrap:anywhere]">
        {artifact.projectName ?? 'No project'} · {artifact.sessionName}
      </p>
      <div className="grid min-h-32 place-items-center overflow-hidden rounded-card border border-line bg-surface">
        {canDownload && text ? (
          <ArtifactExcerpt artifact={artifact} />
        ) : (
          <div className="h-[min(48svh,440px)] w-full">
            <ArtifactImage artifact={artifact} canDownload={canDownload} />
          </div>
        )}
      </div>
      <div className="mt-3 flex flex-wrap gap-2 text-secondary">
        <Link
          to="/sessions/$sessionId"
          params={{ sessionId: artifact.sessionId }}
          className="hov inline-flex min-h-10 items-center gap-1.5 rounded-control px-2.5"
        >
          Open in session
          <Icon name="external" size={14} />
        </Link>
        {canDownload && (
          <a
            href={artifactDownloadPath(artifact.id)}
            download={artifact.name}
            className="hov inline-flex min-h-10 items-center rounded-control px-2.5"
          >
            Download
          </a>
        )}
      </div>
    </Modal>
  );
}
