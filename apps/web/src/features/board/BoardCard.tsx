import type { BoardCard as BoardCardData } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { useId } from 'react';
import { formatDateTime } from '../../lib/format';
import { useNow } from '../../lib/use-now';
import { AgentBadge } from '../../ui/AgentBadge';
import { AGENT_LABELS } from '../../ui/agents';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { TONE_TEXT_CLASS } from '../../ui/tone';
import { WorkerReportDetails } from '../session/panels/info/WorkerReport';
import { formatCardAge, shortBranchName } from './board-format';
import { boardStatePresentation } from './board-state';
import { BoardStateIcon } from './BoardStateIcon';

/** Refresh step of the cards' relative times, in milliseconds. */
const AGE_RESOLUTION_MS = 10_000;

/** Props of {@link CardAge}. */
interface CardAgeProps {
  /** Element id, for the card's accessible description. */
  id: string;
  /** Last activity. */
  at: string;
}

/**
 * The card's relative time ("4m ago"), kept current by the shared clock;
 * the exact time is in its tooltip.
 *
 * @param props - Id and timestamp.
 * @returns The `time` element.
 */
function CardAge({ id, at }: CardAgeProps) {
  const now = useNow(AGE_RESOLUTION_MS);
  return (
    <time
      id={id}
      dateTime={at}
      title={formatDateTime(at)}
      className="num ml-auto flex-none whitespace-nowrap text-ink-3"
    >
      {formatCardAge(at, now)}
    </time>
  );
}

/** Props of {@link BoardCard}. */
export interface BoardCardProps {
  /** The card. */
  card: BoardCardData;
  /** The project's branch prefix, to show `elf-run` for `ao/elf-run/root`; null when unknown. */
  branchPrefix: string | null;
}

/**
 * A session on the board (SPEC.md "Board card"): agent badge and title (two
 * lines at most), branch, pull request number, then the state in its hue
 * and the last activity. The main card links to the session and its report
 * footer can link to the pull request.
 *
 * @remarks
 * The link's accessible name is the title; the state, pull request, branch,
 * agent and time are its description.
 *
 * @param props - Card and branch prefix.
 * @returns The card and any latest report.
 */
export function BoardCard({ card, branchPrefix }: BoardCardProps) {
  const id = useId();
  const state = boardStatePresentation(card.state);
  const ids = {
    title: `${id}-title`,
    agent: `${id}-agent`,
    branch: `${id}-branch`,
    pr: `${id}-pr`,
    state: `${id}-state`,
    time: `${id}-time`,
  };
  const described = [
    ids.state,
    card.pullRequest === null ? null : ids.pr,
    card.branch === null ? null : ids.branch,
    ids.agent,
    ids.time,
  ];
  return (
    <div className="rounded-card border border-line bg-surface transition-colors hover:border-line-strong motion-reduce:transition-none">
      <Link
        to="/sessions/$sessionId"
        params={{ sessionId: card.sessionId }}
        // CARD_ATTRIBUTE and CARD_SESSION_ATTRIBUTE (board-focus.ts).
        data-board-card=""
        data-session-id={card.sessionId}
        aria-labelledby={ids.title}
        aria-describedby={described.filter((part) => part !== null).join(' ')}
        className="block rounded-card text-ink"
      >
        <div className="flex flex-col gap-2.5 px-4 py-3.5">
          <div className="flex items-start gap-2.5">
            <AgentBadge agent={card.driver} size={22} decorative />
            <span id={ids.agent} className="sr-only">
              {AGENT_LABELS[card.driver]}
            </span>
            <span
              id={ids.title}
              className="line-clamp-2 min-w-0 flex-1 text-ui font-semibold [overflow-wrap:anywhere]"
            >
              {card.title}
            </span>
          </div>
          {card.branch !== null && (
            <div className="flex min-w-0 items-center gap-2 text-ink-3">
              <Icon name="branch" size={14} className="flex-none" />
              <span id={ids.branch} title={card.branch} className="mono clip text-code">
                <span className="sr-only">Branch </span>
                {shortBranchName(card.branch, branchPrefix)}
              </span>
            </div>
          )}
          {card.pullRequest !== null && (
            <div className="flex h-5 items-center gap-2">
              <Icon name="pull-request" className="flex-none text-green" />
              <span id={ids.pr} className="num text-ui font-medium">
                <span className="sr-only">Pull request </span>#{card.pullRequest.number}
              </span>
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 border-t border-line px-4 py-2.5 text-secondary leading-5">
          <BoardStateIcon glyph={state.glyph} hue={state.hue} />
          <span
            id={ids.state}
            className={cx('min-w-0 truncate font-medium', TONE_TEXT_CLASS[state.hue])}
          >
            {state.label}
          </span>
          <CardAge id={ids.time} at={card.updatedAt} />
        </div>
      </Link>
      {card.latestWorkerReport !== undefined && (
        <div className="border-t border-line px-4 py-2.5">
          <WorkerReportDetails report={card.latestWorkerReport} />
        </div>
      )}
    </div>
  );
}
