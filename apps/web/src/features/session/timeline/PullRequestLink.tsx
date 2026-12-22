import {
  IssueDocumentRefSchema,
  repositoryDocumentMatches,
  sourceControlRepositoryOf,
  type PullRequestLink as LinkIdentity,
  type SessionIssueDocument,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { createContext, useContext, type ContextType, type ReactNode } from 'react';
import { issueRefOf } from '../documents/document-ref';
import { IssueGlyph } from '../documents/DocumentTabs';
import { useDocumentNavigation } from '../documents/open-documents';
import { sessionIssueQuery } from '../documents/queries';
import { pullRequestQuery } from '../panels/info/queries';
import { lookupPullRequest } from '../../../lib/pull-request-lookup';
import { PullRequestChip } from '../../../ui/PullRequestChip';
import { RepositoryDocumentChip } from '../../../ui/RepositoryDocumentChip';
import { cx } from '../../../ui/cx';
import { ISSUE_STATE_LOOK, issueStateOf } from '../../../ui/document-state';
import { Icon } from '../../../ui/Icon';
import { TONE_TEXT_CLASS } from '../../../ui/tone';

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
  onOpen,
}: {
  projectId: string;
  href: string;
  link: LinkIdentity;
  onOpen?: () => void;
}) {
  const { data } = useQuery({
    queryKey: ['pull-request-preview', projectId, link.url.toLowerCase()],
    queryFn: () => lookupPullRequest(projectId, link.url),
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  return <PullRequestChip href={href} link={link} preview={data} onOpen={onOpen} />;
}

/**
 * Enriches a PR-shaped chat link using only the current session's project.
 * @param props - Original URL and parsed link identity.
 * @returns An enriched chip or its number-and-repository fallback.
 */
export function PullRequestLink({ href, link }: { href: string; link: LinkIdentity }) {
  const scope = useContext(ChatRepositoryLinks);
  return scope === null ? (
    <PullRequestChip href={href} link={link} />
  ) : (
    <SessionPullRequest scope={scope} href={href} link={link} />
  );
}

/**
 * Opens the session's own pull request in its center pane instead of on the
 * git host (a click with a modifier key still opens the host's page).
 *
 * @param props - Session, the host URL and the parsed pull request identity.
 * @returns A preview chip with an in-app action for readable repository documents.
 */
function SessionPullRequest({
  scope,
  href,
  link,
}: {
  scope: RepositoryLinks;
  href: string;
  link: LinkIdentity;
}) {
  const { sessionId, projectId, repoUrl } = scope;
  const { data } = useQuery({ ...pullRequestQuery(sessionId), refetchOnMount: false });
  const { open } = useDocumentNavigation(sessionId);
  const own =
    data?.kind === 'found' && data.pullRequest.url.toLowerCase() === link.url.toLowerCase();
  const inRepository =
    projectId !== null && repoUrl !== null && repositoryDocumentMatches(link, repoUrl);
  const onOpen =
    own || inRepository
      ? () => {
          open({ kind: 'pull', number: link.number });
        }
      : undefined;
  return projectId === null ? (
    <PullRequestChip href={href} link={link} onOpen={onOpen} />
  ) : (
    <ConnectedChip projectId={projectId} href={href} link={link} onOpen={onOpen} />
  );
}

type IssueLinkIdentity =
  | {
      provider: 'github' | 'gitlab';
      ref: string;
      origin: string;
      repository: LinkIdentity['repository'];
    }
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
  const gitlab = /^(\/[^/]+(?:\/[^/]+)+)\/-\/issues\/([1-9]\d{0,14})\/?$/.exec(url.pathname);
  if (gitlab?.[1] !== undefined && gitlab[2] !== undefined) {
    const repository = sourceControlRepositoryOf('gitlab', url.host, url.origin + gitlab[1]);
    return repository === null
      ? null
      : { provider: 'gitlab', ref: gitlab[2], origin: url.origin, repository };
  }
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
  const { open } = useDocumentNavigation(sessionId);
  const ownIssue = own.data != null && sameIssuePage(own.data.url, href) ? own.data : undefined;
  const inRepository =
    projectId !== null &&
    repoUrl !== null &&
    (link.provider === 'github' || link.provider === 'gitlab') &&
    repositoryDocumentMatches(link, repoUrl);
  const repositoryIssue = link.provider === 'github' || link.provider === 'gitlab';
  // The issue view's own query: one cached read serves the chip, the tab and the view.
  const other = useQuery(
    sessionIssueQuery(
      sessionId,
      projectId !== null && ownIssue === undefined && (inRepository || !repositoryIssue),
      link.ref,
    ),
  );
  const issue =
    ownIssue ??
    (projectId !== null && other.data != null && sameIssuePage(other.data.url, href)
      ? other.data
      : undefined);
  const ref = issue === undefined ? link.ref : issueRefOf(issue.key);
  if (!inRepository && issue === undefined) return children;
  return (
    <IssueChip
      href={href}
      link={link}
      issue={issue}
      onOpen={() => {
        open({ kind: 'issue', ref });
      }}
    />
  );
}

const ISSUE_HOST = { github: 'GitHub', gitlab: 'GitLab', jira: 'Jira', linear: 'Linear' } as const;

function IssueChip({
  href,
  link,
  issue,
  onOpen,
}: {
  href: string;
  link: IssueLinkIdentity;
  issue: SessionIssueDocument | undefined;
  onOpen: () => void;
}) {
  const host = ISSUE_HOST[link.provider];
  const inRepository = link.provider === 'github' || link.provider === 'gitlab';
  const key = inRepository ? `#${link.ref}` : link.ref;
  const repository = inRepository ? `${link.repository.owner}/${link.repository.name}` : host;
  const state = issue === undefined ? null : issueStateOf(issue);
  const look = state === null ? null : ISSUE_STATE_LOOK[state];
  // Like a pull request chip: the title once read, the repository until then.
  const name = issue?.title ?? repository;
  return (
    <RepositoryDocumentChip
      href={href}
      label={`${look === null ? 'Issue' : `${look.label} issue`} ${key} ${name}`}
      previewLabel={`Issue ${key}`}
      externalLabel="Open issue"
      hostLabel={host}
      onOpen={onOpen}
      summary={
        <div>
          <div className="flex items-start gap-2">
            <p className="m-0 flex-1 text-ui font-semibold text-ink [overflow-wrap:anywhere]">
              {issue?.title ?? `Issue ${key}`}
            </p>
            {look !== null ? (
              <span className={cx('shrink-0', TONE_TEXT_CLASS[look.tone])}>{look.label}</span>
            ) : (
              issue?.status != null && <span className="shrink-0">{issue.status}</span>
            )}
          </div>
          <p className="m-0 text-ink-3 [overflow-wrap:anywhere]">
            {repository} · {key}
          </p>
        </div>
      }
    >
      {look === null ? (
        <IssueGlyph size={13} className="shrink-0 text-ink-3" />
      ) : (
        <Icon name={look.icon} size={13} className={cx('shrink-0', TONE_TEXT_CLASS[look.tone])} />
      )}
      <span className="num shrink-0">{key}</span>
      <span className="clip">{name}</span>
    </RepositoryDocumentChip>
  );
}
