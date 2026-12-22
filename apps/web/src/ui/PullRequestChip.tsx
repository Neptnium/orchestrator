import type { ChecksState, PullRequestLink, PullRequestPreview, ReviewState } from '@app/protocol';
import { formatRelativeTime } from '../lib/format';
import { cx } from './cx';
import { PULL_REQUEST_STATE_LOOK as STATES } from './document-state';
import { Icon } from './Icon';
import { RepositoryDocumentChip } from './RepositoryDocumentChip';
import { StatusDot } from './StatusDot';
import { type StatusTone, TONE_TEXT_CLASS } from './tone';

const CHECKS: Record<ChecksState, { label: string; tone: StatusTone }> = {
  none: { label: 'No checks', tone: 'idle' },
  pending: { label: 'Checks pending', tone: 'blue' },
  passing: { label: 'Checks passing', tone: 'green' },
  failing: { label: 'Checks failing', tone: 'red' },
};

const REVIEWS: Record<ReviewState, string> = {
  none: 'No review',
  required: 'Review required',
  approved: 'Approved',
  changes_requested: 'Changes requested',
};

function RequestSummary({
  repo,
  number,
  preview,
}: {
  repo: string;
  number: string;
  preview: PullRequestPreview | null;
}) {
  const state = preview === null ? null : STATES[preview.state];
  const checks = preview?.checks;
  return (
    <>
      <div>
        <div className="flex items-start gap-2">
          <p className="m-0 flex-1 text-ui font-semibold text-ink [overflow-wrap:anywhere]">
            {preview?.title || number}
          </p>
          {state !== null && (
            <span className={cx('shrink-0', TONE_TEXT_CLASS[state.tone])}>{state.label}</span>
          )}
        </div>
        <p className="m-0 text-ink-3 [overflow-wrap:anywhere]">
          {repo}
          {preview?.title ? ` · ${number}` : ''}
        </p>
      </div>
      {preview !== null && (
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 border-t border-line pt-2">
          <dt className="text-ink-3">Branches</dt>
          <dd className="mono m-0 min-w-0 [overflow-wrap:anywhere]">
            {preview.head} → {preview.base}
          </dd>
          <dt className="text-ink-3">Author</dt>
          <dd className="m-0 [overflow-wrap:anywhere]">{preview.author ?? 'Unavailable'}</dd>
          <dt className="text-ink-3">Checks</dt>
          <dd className="m-0 min-w-0">
            {checks == null ? 'Unavailable' : CHECKS[checks.state].label}
            {checks != null && checks.items.length > 0 && (
              <ul className="m-0 list-none space-y-0.5 p-0 pt-1 text-meta text-ink-3">
                {checks.items.map(({ name, state }, index) => (
                  <li key={index} className="flex min-w-0 items-center gap-1.5">
                    <StatusDot
                      tone={
                        state === 'passing'
                          ? 'green'
                          : state === 'failing'
                            ? 'red'
                            : state === 'pending'
                              ? 'blue'
                              : 'idle'
                      }
                      size={6}
                    />
                    <span className="clip">{name}</span>
                    <span className="sr-only"> {state}</span>
                  </li>
                ))}
              </ul>
            )}
          </dd>
          <dt className="text-ink-3">Review</dt>
          <dd className="m-0">
            {preview.reviewState === null ? 'Unavailable' : REVIEWS[preview.reviewState]}
          </dd>
          <dt className="text-ink-3">Updated</dt>
          <dd className="m-0">
            <time dateTime={preview.updatedAt} title={preview.updatedAt}>
              {formatRelativeTime(preview.updatedAt)}
            </time>
          </dd>
        </dl>
      )}
    </>
  );
}

/**
 * A linked pull request with a status-colored glyph and details on hover, focus or phone tap.
 * @param props - Original page URL, parsed link identity and optional project-authorized preview.
 * @returns The interactive chat chip.
 */
export function PullRequestChip({
  href,
  link,
  preview = null,
  onOpen,
}: {
  href: string;
  link: PullRequestLink;
  preview?: PullRequestPreview | null;
  onOpen?: () => void;
}) {
  const number = `#${link.number}`;
  const repo = `${link.repository.owner}/${link.repository.name}`;
  const state = preview === null ? null : STATES[preview.state];
  const ci =
    preview?.checks == null || preview.checks.state === 'none'
      ? null
      : CHECKS[preview.checks.state];
  // The state leads the name: the icon's shape and colour say it to sight.
  const label = `${state === null ? 'Pull request' : `${state.label} pull request`} ${number} ${preview?.title || repo}${ci === null ? '' : `, ${ci.label}`}`;
  return (
    <RepositoryDocumentChip
      href={href}
      label={label}
      previewLabel={`Pull request ${number}`}
      externalLabel="Open pull request"
      hostLabel={link.provider === 'gitlab' ? 'GitLab' : 'GitHub'}
      summary={<RequestSummary repo={repo} number={number} preview={preview} />}
      onOpen={onOpen}
    >
      <Icon
        name={state === null ? 'pull-request' : state.icon}
        size={13}
        className={cx('shrink-0', state === null ? 'text-ink-3' : TONE_TEXT_CLASS[state.tone])}
      />
      <span className="num shrink-0">{number}</span>
      <span className="clip">{preview?.title || repo}</span>
      {ci !== null && <StatusDot tone={ci.tone} size={7} />}
    </RepositoryDocumentChip>
  );
}
