import { promptSourceLabel, type PromptSource } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useIsMobile } from '../../shell/use-is-mobile';
import { AgentBadge } from '../../ui/AgentBadge';
import { Icon } from '../../ui/Icon';
import type { ChatPromptProps } from '../../shell/extensions';
import { formatClock } from './format';

/** Height of a folded message, in pixels: four chat lines on desktop, three on phones. */
const FOLDED_HEIGHT = { desktop: 96, mobile: 72 } as const;

/** Fade at the bottom of a folded message (V2Conversation.html). */
const FADE = 'linear-gradient(#000 55%, transparent)';

/**
 * Tells whether an element's content is taller than the element.
 *
 * @param element - A clamped element.
 * @returns True when part of its content is hidden.
 */
function overflows(element: HTMLElement): boolean {
  return element.scrollHeight > element.clientHeight + 1;
}

/** Props of {@link OrchestratorMessage}. */
export interface OrchestratorMessageProps {
  /** The message, as the worker's agent read it. */
  text: string;
  /** Its source: the orchestrator session that sent it. */
  source: Extract<PromptSource, { kind: 'orchestrator' }>;
  /** When the worker's runner accepted it. */
  ts: string;
  /** The session timeline’s Markdown renderer. */
  MessageText: ChatPromptProps['MessageText'];
}

/**
 * A message of the orchestrator in a worker's chat (SPEC.md "Chat blocks",
 * V2Conversation.html, V2MobileSession.html): the orchestrator badge, its
 * name in bold, linking to its chat, the message after it, the time on the
 * right; never the user's bubble. A long message is folded to a few lines
 * with "Show more". On phones the name and the time head the message.
 *
 * @param props - Text, source and time.
 * @returns The block.
 */
export function OrchestratorMessage({ text, source, ts, MessageText }: OrchestratorMessageProps) {
  const isMobile = useIsMobile();
  const bodyId = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [long, setLong] = useState(false);
  const folded = !expanded;

  // Folded: measure whether the text overflows (on resize too). Unfolded, it stays long.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (body === null || !folded) return;
    setLong(overflows(body));
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      setLong(overflows(body));
    });
    observer.observe(body);
    return () => {
      observer.disconnect();
    };
  }, [folded, text, isMobile]);

  const author = (
    <Link
      to="/sessions/$sessionId"
      params={{ sessionId: source.sessionId }}
      title="Open the orchestrator’s chat"
      className="font-semibold text-ink no-underline hover:underline"
    >
      {promptSourceLabel(source)}
    </Link>
  );
  const time = (
    <time dateTime={ts} className="num flex-none text-meta text-ink-3">
      {formatClock(ts)}
    </time>
  );
  const height = isMobile ? FOLDED_HEIGHT.mobile : FOLDED_HEIGHT.desktop;
  const body = (
    <div
      id={bodyId}
      ref={bodyRef}
      className="min-w-0 overflow-hidden [overflow-wrap:anywhere]"
      onFocus={({ target, currentTarget }) => {
        if (
          folded &&
          (currentTarget.scrollTop > 0 ||
            target.getBoundingClientRect().bottom > currentTarget.getBoundingClientRect().bottom)
        ) {
          setExpanded(true);
        }
      }}
      style={
        folded
          ? {
              maxHeight: height,
              maskImage: long ? FADE : undefined,
              WebkitMaskImage: long ? FADE : undefined,
            }
          : undefined
      }
    >
      <MessageText text={text} lead={isMobile ? undefined : author} />
    </div>
  );
  const toggle = (long || expanded) && (
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={bodyId}
      onClick={() => {
        setExpanded(!expanded);
      }}
      className="hov -mx-1.5 inline-flex h-[26px] items-center gap-1.5 self-start rounded-chip border-0 bg-transparent px-1.5 text-ui text-ink-3 mobile:h-10"
    >
      {expanded ? 'Show less' : 'Show more'}
      <Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={12} className="flex-none" />
    </button>
  );

  if (isMobile) {
    return (
      <article aria-label="Message from the orchestrator" className="flex min-w-0 flex-col gap-1.5">
        <div className="flex min-w-0 items-center gap-2.5 text-chat">
          <AgentBadge agent="orchestrator" />
          {author}
          <span className="flex-1" />
          {time}
        </div>
        {body}
        {toggle}
      </article>
    );
  }
  return (
    <article
      aria-label="Message from the orchestrator"
      className="grid min-w-0 grid-cols-[18px_minmax(0,1fr)_auto] items-start gap-x-2.5 text-chat"
    >
      <span className="flex pt-[3px]">
        <AgentBadge agent="orchestrator" />
      </span>
      <div className="flex min-w-0 flex-col gap-1.5">
        {body}
        {toggle}
      </div>
      <span className="pt-0.5">{time}</span>
    </article>
  );
}
