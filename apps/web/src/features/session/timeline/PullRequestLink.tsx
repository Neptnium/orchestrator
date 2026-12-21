import {
  IssueDocumentRefSchema,
  repositoryDocumentMatches,
  sourceControlRepositoryOf,
  type PullRequestLink as LinkIdentity,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import {
  createContext,
  useContext,
  type ContextType,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { issueRefOf, type DocumentRef } from '../documents/document-ref';
import { useDocumentNavigation } from '../documents/open-documents';
import { sessionIssueQuery } from '../documents/queries';
import { pullRequestQuery } from '../panels/info/queries';
import { lookupPullRequest } from '../../../lib/pull-request-lookup';
import { PullRequestChip } from '../../../ui/PullRequestChip';

/** The current timeline's session, repository, and readable project. */
export const ChatRepositoryLinks = createContext<{
  sessionId: string;
  projectId: string | null;
  repoUrl: string | null;
} | null>(null);

type RepositoryLinks = NonNullable<ContextType<typeof ChatRepositoryLinks>>;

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
  const scope = useContext(ChatRepositoryLinks);
  const projectId = scope?.projectId ?? null;
  const chip =
    projectId === null ? (
      <PullRequestChip href={href} link={link} />
    ) : (
      <ConnectedChip projectId={projectId} href={href} link={link} />
    );
  return scope === null ? (
    chip
  ) : (
    <SessionPullRequest scope={scope} link={link}>
      {chip}
    </SessionPullRequest>
  );
}

/**
 * Opens the session's own pull request in its center pane instead of on the
 * git host (a click with a modifier key still opens the host's page).
 *
 * @param props - Session, the chip's link and the chip.
 * @returns The chip, intercepting its plain clicks when it names the session's pull request.
 */
function SessionPullRequest({
  scope,
  link,
  children,
}: {
  scope: RepositoryLinks;
  link: LinkIdentity;
  children: ReactNode;
}) {
  const { sessionId, projectId, repoUrl } = scope;
  const { data } = useQuery({ ...pullRequestQuery(sessionId), refetchOnMount: false });
  const own =
    data?.kind === 'found' && data.pullRequest.url.toLowerCase() === link.url.toLowerCase();
  if (
    !own &&
    !(projectId !== null && repoUrl !== null && repositoryDocumentMatches(link, repoUrl))
  ) {
    return children;
  }
  return (
    <CenterLink sessionId={sessionId} doc={{ kind: 'pull', number: link.number }}>
      {children}
    </CenterLink>
  );
}

function CenterLink({
  sessionId,
  doc,
  children,
}: {
  sessionId: string;
  doc: DocumentRef;
  children: ReactNode;
}) {
  const { open } = useDocumentNavigation(sessionId);
  const onClickCapture = (event: MouseEvent<HTMLSpanElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    if ((event.target as HTMLElement).closest('a') === null) return;
    event.preventDefault();
    event.stopPropagation();
    open(doc);
  };
  return (
    <span className="contents" onClickCapture={onClickCapture}>
      {children}
    </span>
  );
}

type IssueLinkIdentity =
  | { provider: 'github'; ref: string; origin: string; repository: LinkIdentity['repository'] }
  | { provider: 'jira' | 'linear'; ref: string };

/**
 * Recognizes repository and supported linked-tracker issue URLs.
 * @param href - The original Markdown destination.
 * @returns The issue identity, or null for a generic web link.
 */
export function issueLinkOf(href: string): IssueLinkIdentity | null {
  const url = URL.parse(href);
  if (url === null || !/^https?:$/.test(url.protocol) || url.username !== '' || url.password !== '')
    return null;
  const github = /^(\/[^/]+\/[^/]+)\/issues\/([1-9]\d{0,14})\/?$/.exec(url.pathname);
  if (github?.[1] !== undefined && github[2] !== undefined) {
    const repository = sourceControlRepositoryOf('github', url.host, url.origin + github[1]);
    return repository === null
      ? null
      : { provider: 'github', ref: github[2], origin: url.origin, repository };
  }
  const provider =
    url.hostname === 'linear.app'
      ? 'linear'
      : url.hostname.endsWith('.atlassian.net')
        ? 'jira'
        : null;
  if (provider === null) return null;
  const ref = (
    provider === 'linear' ? /^\/[^/]+\/issue\/([^/]+)(?:\/[^/]+)?\/?$/ : /^\/browse\/([^/]+)\/?$/
  ).exec(url.pathname)?.[1];
  return ref !== undefined && IssueDocumentRefSchema.safeParse(ref).success && ref.includes('-')
    ? { provider, ref }
    : null;
}

function sameIssuePage(a: string, b: string): boolean {
  const first = URL.parse(a);
  const second = URL.parse(b);
  if (first === null || second === null || first.origin !== second.origin) return false;
  return (
    first.pathname.replace(/\/$/, '').toLowerCase() ===
    second.pathname.replace(/\/$/, '').toLowerCase()
  );
}

/**
 * Opens a linked or repository issue in the session's center pane when permitted.
 * @param props - Original URL, parsed issue identity and rendered link.
 * @returns The link with center-pane navigation when the issue is in scope.
 */
export function IssueLink({
  href,
  link,
  children,
}: {
  href: string;
  link: IssueLinkIdentity;
  children: ReactNode;
}) {
  const scope = useContext(ChatRepositoryLinks);
  return scope === null ? (
    children
  ) : (
    <SessionIssueLink scope={scope} href={href} link={link}>
      {children}
    </SessionIssueLink>
  );
}

function SessionIssueLink({
  scope,
  href,
  link,
  children,
}: {
  scope: RepositoryLinks;
  href: string;
  link: IssueLinkIdentity;
  children: ReactNode;
}) {
  const { sessionId, projectId, repoUrl } = scope;
  const own = useQuery(sessionIssueQuery(sessionId));
  const tracker = useQuery(
    sessionIssueQuery(sessionId, projectId !== null && link.provider !== 'github', link.ref),
  );
  const issue = own.data != null && sameIssuePage(own.data.url, href) ? own.data : tracker.data;
  if (issue != null && sameIssuePage(issue.url, href)) {
    return (
      <CenterLink sessionId={sessionId} doc={{ kind: 'issue', ref: issueRefOf(issue.key) }}>
        {children}
      </CenterLink>
    );
  }
  if (
    projectId !== null &&
    repoUrl !== null &&
    link.provider === 'github' &&
    repositoryDocumentMatches(link, repoUrl)
  ) {
    return (
      <CenterLink sessionId={sessionId} doc={{ kind: 'issue', ref: link.ref }}>
        {children}
      </CenterLink>
    );
  }
  return children;
}
