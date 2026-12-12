import { APP_DISPLAY_NAME } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { useEffect } from 'react';
import { ContentPanel } from '../../shell/ContentPanel';
import { useShellLayout } from '../../shell/layout';
import { TopBar } from '../../shell/TopBar';
import { Wordmark } from '../../ui/Wordmark';
import { NewTaskButton } from './NewTaskButton';
import { SessionList } from './SessionList';

/**
 * The home page (`/`). On desktop the sessions are in the sidebar, so the
 * panel holds the empty-state question and the "+ Task" button. On phones,
 * where the sidebar is a drawer, it lists the sessions.
 *
 * @returns The page.
 */
export function HomePage() {
  const { isMobile } = useShellLayout();

  useEffect(() => {
    document.title = APP_DISPLAY_NAME;
  }, []);

  return (
    <>
      <TopBar page={{ kind: 'page' }}>
        {isMobile && (
          <Link to="/" className="rounded-control px-1 text-ink">
            <Wordmark />
          </Link>
        )}
      </TopBar>
      <ContentPanel>
        {isMobile ? (
          <div className="flex min-w-0 flex-1 flex-col gap-2 overflow-y-auto px-3 pt-4 pb-6">
            <h1 className="m-0 px-2.5 text-section">Sessions</h1>
            <SessionList />
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 overflow-y-auto">
            <div className="m-auto flex max-w-chat flex-col items-center gap-3 px-8 py-10 text-center">
              <h1 className="m-0 text-display">What should an agent work on?</h1>
              <p className="m-0 max-w-[480px] text-chat text-ink-3">
                Each task runs an agent in its own sandbox. Follow it live, answer its questions,
                and stop it when you are done.
              </p>
              <div className="pt-3">
                <NewTaskButton variant="primary" />
              </div>
            </div>
          </div>
        )}
      </ContentPanel>
    </>
  );
}
