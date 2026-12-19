import type { ContextDocument, ContextVersionSummary } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { errorMessage } from '../../lib/http';
import { formatRelativeTime } from '../../lib/format';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { FieldMessage } from '../project-settings/layout';
import { AgentText } from '../session/timeline/AgentText';
import { restoreContextVersion } from './api';
import { sizeText } from './format';
import { CONTEXT_QUERY_KEY, contextVersionQuery, contextVersionsQuery } from './queries';

/** Props of {@link VersionHistory}. */
export interface VersionHistoryProps {
  /** Organization. */
  organizationId: string;
  /** The current document. */
  document: ContextDocument;
  /** Whether the caller may restore a version. */
  canManage: boolean;
  /** Clock for relative times. */
  now: number | undefined;
  /** A version was restored (the new current document). */
  onRestored?: (document: ContextDocument) => void;
}

/**
 * What a version did, in words.
 *
 * @param version - Version.
 * @returns "Created", "Edited" or "Restored version N".
 */
function changeText(version: ContextVersionSummary): string {
  if (version.change === 'created') return 'Created';
  if (version.change === 'restored') return `Restored version ${String(version.restoredFrom)}`;
  return 'Edited';
}

/**
 * The text of one version, loaded when shown.
 *
 * @param props - Organization, document and version.
 * @returns The rendered Markdown.
 */
function VersionText({
  organizationId,
  documentId,
  version,
}: {
  organizationId: string;
  documentId: string;
  version: number;
}) {
  const query = useQuery(contextVersionQuery(organizationId, documentId, version));
  if (query.data === undefined) {
    return query.isError ? (
      <FieldMessage>{errorMessage(query.error)}</FieldMessage>
    ) : (
      <Spinner label="Loading the version" />
    );
  }
  return (
    <div className="min-w-0 rounded-control border border-line px-3 py-2">
      <AgentText text={query.data.body} />
    </div>
  );
}

/**
 * A document's history: who changed what and when, each version viewable,
 * and a restore for admins (as a new version).
 *
 * @param props - Document, permissions and restore handler.
 * @returns The history group.
 */
export function VersionHistory({
  organizationId,
  document,
  canManage,
  now,
  onRestored,
}: VersionHistoryProps) {
  const client = useQueryClient();
  const query = useQuery(contextVersionsQuery(organizationId, document.id));
  const [shown, setShown] = useState<number | null>(null);
  const [restoring, setRestoring] = useState<number | null>(null);
  const restore = useMutation({
    mutationFn: (version: number) =>
      restoreContextVersion(organizationId, document.id, version, document.version),
    onSuccess: async (restored) => {
      setRestoring(null);
      onRestored?.(restored);
      await client.invalidateQueries({ queryKey: CONTEXT_QUERY_KEY });
    },
  });
  return (
    <SettingsGroup title="Version history" className="py-1">
      {query.data === undefined ? (
        query.isError ? (
          <FieldMessage>{errorMessage(query.error)}</FieldMessage>
        ) : (
          <div className="flex justify-center py-4">
            <Spinner label="Loading the history" />
          </div>
        )
      ) : (
        <ol aria-label="Versions" className="m-0 list-none p-0">
          {query.data.versions.map((version) => (
            <li
              key={version.version}
              className="flex min-w-0 flex-col gap-2 border-b border-line py-2.5 last:border-b-0"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <span className="text-ui font-medium text-ink">
                  Version {version.version}
                  {version.version === document.version ? ' (current)' : ''}
                </span>
                <span className="min-w-0 flex-1 text-meta text-ink-3 [overflow-wrap:anywhere]">
                  {changeText(version)} {formatRelativeTime(version.changedAt, now)} by{' '}
                  {version.changedBy.name ?? 'a deleted account'} · {sizeText(version.bytes)}
                </span>
                <Button
                  size="xs"
                  touchTarget
                  aria-expanded={shown === version.version}
                  onClick={() => {
                    setShown(shown === version.version ? null : version.version);
                  }}
                >
                  {shown === version.version ? 'Hide' : 'View'}
                </Button>
                {canManage && version.version !== document.version && (
                  <Button
                    size="xs"
                    touchTarget
                    onClick={() => {
                      setRestoring(version.version);
                    }}
                  >
                    Restore
                  </Button>
                )}
              </div>
              {shown === version.version && (
                <VersionText
                  organizationId={organizationId}
                  documentId={document.id}
                  version={version.version}
                />
              )}
            </li>
          ))}
        </ol>
      )}
      <ConfirmDialog
        open={restoring !== null}
        title={`Restore version ${String(restoring)}?`}
        description="It becomes a new version; the current text stays in the history."
        confirmLabel="Restore"
        pendingLabel="Restoring"
        pending={restore.isPending}
        error={restore.error}
        onConfirm={() => {
          if (restoring !== null) restore.mutate(restoring);
        }}
        onClose={() => {
          setRestoring(null);
          restore.reset();
        }}
      />
    </SettingsGroup>
  );
}
