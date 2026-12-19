import { artifactAnchorKind, type Artifact, type ArtifactAnchor } from '@app/protocol';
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
import { SelectableImage, SelectableLines } from './AnchorSelection';
import { ArtifactPublications } from './ArtifactPublications';
import { ArtifactCommentsPanel } from './ArtifactCommentsPanel';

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

function ArtifactExcerpt({
  artifact,
  active,
  onSelect,
}: {
  artifact: Artifact;
  active: ArtifactAnchor;
  onSelect: (anchor: ArtifactAnchor) => void;
}) {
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
      {query.data ? (
        <SelectableLines content={query.data} active={active} onSelect={onSelect} />
      ) : (
        <p className="p-4 text-secondary text-ink-3">This file is empty.</p>
      )}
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
  artifact: Artifact;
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
 * Shows an accessible artifact preview with versioned comments.
 * @param props - Selected artifact, byte access, optional source label and close handler.
 * @returns The preview panel and its actions.
 */
export function ArtifactPreview({
  artifact,
  canDownload,
  source,
  onClose,
}: {
  artifact: Artifact;
  canDownload: boolean;
  source?: string;
  onClose: () => void;
}) {
  const kind = artifactAnchorKind(artifact.mediaType);
  const [selection, setSelection] = useState<ArtifactAnchor>({ kind: 'artifact' });
  const [active, setActive] = useState<ArtifactAnchor>({ kind: 'artifact' });
  const onSelect = (anchor: ArtifactAnchor) => {
    setSelection(anchor);
    setActive(anchor);
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={artifact.name}
      showCloseButton
      className="max-w-[1080px] [&>button[aria-label=Close]]:absolute [&_h2]:min-w-0 [&_h2]:[overflow-wrap:anywhere]"
    >
      {source && (
        <p className="mb-3 text-secondary text-ink-3 [overflow-wrap:anywhere]">{source}</p>
      )}
      <div className="grid items-start gap-4 min-[900px]:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <div className="grid min-w-0 content-start gap-3">
          <div className="grid min-h-32 min-w-0 place-items-center overflow-hidden rounded-card border border-line bg-surface">
            {canDownload && kind === 'lines' ? (
              <ArtifactExcerpt artifact={artifact} active={active} onSelect={onSelect} />
            ) : canDownload && kind === 'image' ? (
              <SelectableImage
                src={artifactDownloadPath(artifact.id)}
                name={artifact.name}
                active={active}
                onSelect={onSelect}
              />
            ) : (
              <div className="h-32 w-full">
                <ArtifactImage artifact={artifact} canDownload={canDownload} />
              </div>
            )}
          </div>
          {canDownload && <ArtifactPublications artifact={artifact} />}
        </div>
        <ArtifactCommentsPanel
          artifact={artifact}
          selection={selection}
          onLocate={setActive}
          onClear={() => {
            onSelect({ kind: 'artifact' });
          }}
        />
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
