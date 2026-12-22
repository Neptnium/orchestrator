import {
  IssueDocumentRefSchema,
  repositoryDocumentMatches,
  sourceControlRepositoryOf,
  type IssueReference,
  type PullRequestLink as LinkIdentity,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { createContext, useContext, useState, type ContextType, type ReactNode } from 'react';
import { issueRefOf } from '../documents/document-ref';
import { IssueGlyph } from '../documents/DocumentTabs';
import { issueReferenceQuery } from '../documents/issue-lookup';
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
export function PullRequestLink({
  href,
  link,
  eager = true,
}: {
  href: string;
  link: LinkIdentity;
  /**
   * False for a reference past the text's bound: the chip then shows the
   * number and the repository, without asking the provider for its preview.
   */
  eager?: boolean;
}) {
  const scope = useContext(ChatRepositoryLinks);
  return scope === null ? (
    <PullRequestChip href={href} link={link} />
  ) : (
    <SessionPullRequest scope={scope} href={href} link={link} eager={eager} />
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
  eager,
}: {
  scope: RepositoryLinks;
  href: string;
  link: LinkIdentity;
  eager: boolean;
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
  return projectId === null || !eager ? (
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
  eager = true,
  children,
}: {
  href: string;
  link: IssueLinkIdentity;
  /**
   * False for a reference past the text's bound: the issue is read from the
   * provider only when the reader points at the chip or gives it focus, for
   * its preview, and the chip in the text keeps showing what it knows.
   */
  eager?: boolean;
  children: ReactNode;
}) {
  const scope = useContext(ChatRepositoryLinks);
  return scope === null ? (
    children
  ) : (
    <SessionIssueLink scope={scope} href={href} link={link} eager={eager}>
      {children}
    </SessionIssueLink>
  );
}

function SessionIssueLink({
  scope,
  href,
  link,
  eager,
  children,
}: {
  scope: RepositoryLinks;
  href: string;
  link: IssueLinkIdentity;
  eager: boolean;
  children: ReactNode;
}) {
  const { sessionId, projectId, repoUrl } = scope;
  // A chip asks for identity and state only, with every other chip of its
  // text in one request; past the text's bound it waits for the reader's interest.
  const [interested, setInterested] = useState(false);
  const wanted = eager || interested;
  const own = useQuery(sessionIssueQuery(sessionId));
  const { open } = useDocumentNavigation(sessionId);
  const ownIssue = own.data != null && sameIssuePage(own.data.url, href) ? own.data : undefined;
  const inRepository =
    projectId !== null &&
    repoUrl !== null &&
    (link.provider === 'github' || link.provider === 'gitlab') &&
    repositoryDocumentMatches(link, repoUrl);
  const repositoryIssue = link.provider === 'github' || link.provider === 'gitlab';
  const other = useQuery(
    issueReferenceQuery(
      sessionId,
      link.ref,
      wanted && projectId !== null && ownIssue === undefined && (inRepository || !repositoryIssue),
    ),
  );
  const issue: IssueReference | undefined =
    ownIssue ??
    (projectId !== null && other.data != null && sameIssuePage(other.data.url, href)
      ? other.data
      : undefined);
  const ref = issue === undefined ? link.ref : issueRefOf(issue.key);
  if (!inRepository && issue === undefined) return children;
  const chip = (
    <IssueChip
      href={href}
      link={link}
      issue={issue}
      // What the text shows does not change under the pointer.
      inline={eager ? issue : undefined}
      onOpen={() => {
        open({ kind: 'issue', ref });
      }}
    />
  );
  if (eager) return chip;
  const want = (): void => {
    setInterested(true);
  };
  return (
    <span onPointerOver={want} onFocus={want}>
      {chip}
    </span>
  );
}

const ISSUE_HOST = { github: 'GitHub', gitlab: 'GitLab', jira: 'Jira', linear: 'Linear' } as const;

function IssueChip({
  href,
  link,
  issue,
  inline,
  onOpen,
}: {
  href: string;
  link: IssueLinkIdentity;
  /** The issue once resolved, for the preview. */
  issue: IssueReference | undefined;
  /** The issue the chip itself shows (its state icon and title); none shows the repository. */
  inline: IssueReference | undefined;
  onOpen: () => void;
}) {
  const host = ISSUE_HOST[link.provider];
  const inRepository = link.provider === 'github' || link.provider === 'gitlab';
  const key = inRepository ? `#${link.ref}` : link.ref;
  const repository = inRepository ? `${link.repository.owner}/${link.repository.name}` : host;
  const state = issue === undefined ? null : issueStateOf(issue);
  const look = state === null ? null : ISSUE_STATE_LOOK[state];
  // Like a pull request chip: the title once read, the repository until then.
  const shown = inline === undefined ? null : issueStateOf(inline);
  const shownLook = shown === null ? null : ISSUE_STATE_LOOK[shown];
  const name = inline?.title ?? repository;
  return (
    <RepositoryDocumentChip
      href={href}
      label={`${shownLook === null ? 'Issue' : `${shownLook.label} issue`} ${key} ${name}`}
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
      {shownLook === null ? (
        <IssueGlyph size={13} className="shrink-0 text-ink-3" />
      ) : (
        <Icon
          name={shownLook.icon}
          size={13}
          className={cx('shrink-0', TONE_TEXT_CLASS[shownLook.tone])}
        />
      )}
      <span className="num shrink-0">{key}</span>
      <span className="clip">{name}</span>
    </RepositoryDocumentChip>
  );
}
