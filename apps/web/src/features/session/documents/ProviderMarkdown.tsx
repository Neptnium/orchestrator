import { parsePullRequestLink, type RenderedMarkdown } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useRef } from 'react';
import { projectQuery } from '../../projects/queries';
import { Markdown } from '../markdown/Markdown';
import type { DocumentRepository } from '../markdown/references';
import type { MarkdownLayout } from '../markdown/render';
import { sessionQuery } from '../queries';
import { ChatRepositoryLinks, issueLinkOf } from '../timeline/PullRequestLink';

/**
 * The repository a provider document belongs to, from its web address.
 *
 * @param url - Page of the issue or pull request.
 * @returns The repository; null for a tracker that is not a git host (Jira,
 *   Linear), where nothing is a repository reference.
 */
export function documentRepositoryOf(url: string): DocumentRepository | null {
  const pull = parsePullRequestLink(url);
  if (pull !== null) {
    return {
      provider: pull.provider,
      origin: pull.origin,
      path: `${pull.repository.owner}/${pull.repository.name}`,
    };
  }
  const issue = issueLinkOf(url);
  if (issue?.provider !== 'github' && issue?.provider !== 'gitlab') return null;
  return {
    provider: issue.provider,
    origin: issue.origin,
    path: `${issue.repository.owner}/${issue.repository.name}`,
  };
}

/** Props of {@link ProviderMarkdown}. */
export interface ProviderMarkdownProps {
  /** Session whose center pane shows the document. */
  sessionId: string;
  /** Page of the issue or pull request the text belongs to. */
  url: string;
  /** Body or comment, as written on the provider. */
  text: string;
  /** What the provider's own rendering resolved in it, when the server said. */
  rendered?: RenderedMarkdown;
  /** Type scale: `document` for a body, `chat` for a comment. */
  layout?: MarkdownLayout;
  /**
   * Reads the document again: called once per reading when a signed image
   * address no longer loads (GitHub signs an upload of a private repository
   * for five minutes).
   */
  onStale?: () => void;
  /** When the server read the document, to ask again once per reading only. */
  readAt?: string;
}

/**
 * A body or comment written on the git host or the issue tracker, drawn the
 * way the provider draws it: the `document` profile of the shared renderer,
 * with references resolved against the document's repository and shown as
 * the application's own chips (they open in this center pane).
 *
 * @param props - The text, where it comes from and what the provider resolved.
 * @returns The rendered text.
 */
export function ProviderMarkdown({
  sessionId,
  url,
  text,
  rendered,
  layout = 'document',
  onStale,
  readAt,
}: ProviderMarkdownProps) {
  // Observe the session page's query without asking for the same session again.
  const { data: session } = useQuery({ ...sessionQuery(sessionId), enabled: false });
  const projectId = session?.projectId ?? null;
  const project = useQuery({ ...projectQuery(projectId ?? ''), enabled: projectId !== null });
  const repoUrl = session?.repoUrl ?? null;
  const readableProjectId = project.isSuccess ? projectId : null;
  const scope = useMemo(
    () => ({ sessionId, projectId: readableProjectId, repoUrl }),
    [sessionId, readableProjectId, repoUrl],
  );
  const repository = useMemo(() => documentRepositoryOf(url), [url]);
  const asked = useRef<string | undefined>(undefined);
  const onImageError = useMemo(
    () =>
      onStale === undefined
        ? undefined
        : (src: string): void => {
            // Only a signed address expires; a missing image stays missing.
            if (!src.includes('jwt=') || asked.current === (readAt ?? '')) return;
            asked.current = readAt ?? '';
            onStale();
          },
    [onStale, readAt],
  );
  return (
    <ChatRepositoryLinks value={scope}>
      <Markdown
        text={text}
        profile="document"
        layout={layout}
        repository={repository}
        rendered={rendered}
        onImageError={onImageError}
      />
    </ChatRepositoryLinks>
  );
}
