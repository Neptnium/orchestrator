import type { PullRequestLink as LinkIdentity } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { createContext, useContext, type MouseEvent, type ReactNode } from 'react';
import { useDocumentNavigation } from '../documents/open-documents';
import { pullRequestQuery } from '../panels/info/queries';
import { lookupPullRequest } from '../../../lib/pull-request-lookup';
import { PullRequestChip } from '../../../ui/PullRequestChip';

/** Readable project of the current chat, if it has one. */
export const ChatPullRequestProject = createContext<string | null>(null);

function ConnectedChip({
  projectId,
  href,
  link,
}: {
  projectId: string;
  href: string;
  link: LinkIdentity;
}) {
  const { data } = useQuery({
    queryKey: ['pull-request-preview', projectId, link.url.toLowerCase()],
    queryFn: () => lookupPullRequest(projectId, link.url),
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  return <PullRequestChip href={href} link={link} preview={data} />;
}

/**
 * Enriches a PR-shaped chat link using only the current session's project.
 * @param props - Original URL and parsed link identity.
 * @returns An enriched chip or its number-and-repository fallback.
 */
export function PullRequestLink({ href, link }: { href: string; link: LinkIdentity }) {
  const projectId = useContext(ChatPullRequestProject);
  const chip =
    projectId === null ? (
      <PullRequestChip href={href} link={link} />
    ) : (
      <ConnectedChip projectId={projectId} href={href} link={link} />
    );
  const { sessionId } = useParams({ strict: false });
  return sessionId === undefined ? (
    chip
  ) : (
    <OwnPullRequest sessionId={sessionId} link={link}>
      {chip}
    </OwnPullRequest>
  );
}

/**
 * Opens the session's own pull request in its center pane instead of on the
 * git host (a click with a modifier key still opens the host's page).
 *
 * @param props - Session, the chip's link and the chip.
 * @returns The chip, intercepting its plain clicks when it names the session's pull request.
 */
function OwnPullRequest({
  sessionId,
  link,
  children,
}: {
  sessionId: string;
  link: LinkIdentity;
  children: ReactNode;
}) {
  // The session page keeps this current; the chips only read it.
  const { data } = useQuery({ ...pullRequestQuery(sessionId), refetchOnMount: false });
  const { open } = useDocumentNavigation(sessionId);
  const own =
    data?.kind === 'found' && data.pullRequest.url.toLowerCase() === link.url.toLowerCase();
  if (!own) return children;
  const onClickCapture = (event: MouseEvent<HTMLSpanElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    if ((event.target as HTMLElement).closest('a') === null) return;
    event.preventDefault();
    event.stopPropagation();
    open({ kind: 'pull', number: link.number });
  };
  return (
    <span className="contents" onClickCapture={onClickCapture}>
      {children}
    </span>
  );
}
