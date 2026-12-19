/*
 * Landing layout adapted from HomePage, Copyright 2026 Untrivial.
 * Licensed under the Apache License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0).
 */
import { APP_DISPLAY_NAME } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import { ContentPanel } from '../../shell/ContentPanel';
import { useShellLayout } from '../../shell/layout';
import { TopBar } from '../../shell/TopBar';
import { Icon } from '../../ui/Icon';
import { Wordmark } from '../../ui/Wordmark';
import { FirstTaskFunnel } from '../onboarding/FirstTaskFunnel';
import { SessionList } from './SessionList';

/**
 * The landing page (`/`), with a new session action and the session list on phones.
 * @returns The page.
 */
export function HomePage() {
  const { isMobile } = useShellLayout();
  const newSession = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    document.title = APP_DISPLAY_NAME;
  }, []);

  return (
    <>
      <TopBar page={{ kind: 'page' }}>
        {isMobile && (
          <Link
            to="/"
            aria-label={APP_DISPLAY_NAME}
            className="flex min-h-10 min-w-0 items-center rounded-control px-1 text-ink"
          >
            {/* The name shortens with an ellipsis when the actions need the room. */}
            <Wordmark className="min-w-0 [&>*:first-child]:flex-none [&>span:last-child]:truncate" />
          </Link>
        )}
      </TopBar>
      <ContentPanel>
        <div className="flex min-w-0 flex-1 flex-col overflow-y-auto px-6 py-10 mobile:px-3 mobile:py-4">
          <div className="m-auto w-full max-w-[640px] mobile:mt-0 mobile:mb-5">
            <h1 className="m-0 mb-3 px-3 text-base font-medium tracking-tight">Get started</h1>
            <FirstTaskFunnel onDismiss={() => newSession.current?.focus()} />
            <Link
              ref={newSession}
              to="/chat/new"
              className="flex items-center gap-3 rounded-control bg-surface px-4 py-3 text-ui font-medium text-ink hover:bg-hover"
            >
              <span className="grid size-8 shrink-0 place-items-center text-ink-3">
                <Icon name="message" size={16} />
              </span>
              New session
            </Link>
          </div>
          {isMobile && (
            <section aria-label="Sessions" className="flex min-w-0 flex-col gap-2">
              <h2 className="m-0 px-2.5 text-section">Sessions</h2>
              <SessionList />
            </section>
          )}
        </div>
      </ContentPanel>
    </>
  );
}
