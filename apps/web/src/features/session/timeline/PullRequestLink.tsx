import type { PullRequestLink as LinkIdentity } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { createContext, useContext } from 'react';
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
  return projectId === null ? (
    <PullRequestChip href={href} link={link} />
  ) : (
    <ConnectedChip projectId={projectId} href={href} link={link} />
  );
}
