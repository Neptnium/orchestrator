import { APP_DISPLAY_NAME } from '@app/protocol';
import { useEffect } from 'react';
import { FoundationsRows } from './foundations';
import { StatesRows } from './states';

/**
 * `/dev/ui`: the V2 component gallery. The top half mirrors
 * docs/design/v2/preview/V2Foundations.html (compare them side by side with
 * the screenshot harness); the bottom half shows every primitive in every
 * state, with live overlays to try the keyboard and focus behaviour.
 *
 * @returns The page.
 */
export function Gallery() {
  useEffect(() => {
    const previous = document.title;
    document.title = `UI gallery · ${APP_DISPLAY_NAME}`;
    return () => {
      document.title = previous;
    };
  }, []);

  return (
    <div className="v2 v2-page flex min-h-dvh flex-col gap-5 bg-ambient px-4 pt-6 pb-8 sm:px-8 lg:px-12 lg:pt-10 lg:pb-12">
      <header className="flex flex-col gap-1.5">
        <h1 className="m-0 text-[24px]/[30px] font-semibold tracking-[-0.01em]">Foundations</h1>
        <p className="m-0 text-ink-2">
          Colour, type, radii, frost, controls and icons shared by every V2 screen. Everything below
          is drawn at real size.
        </p>
      </header>
      <main className="flex flex-col gap-5">
        <FoundationsRows />
        <h2 className="m-0 pt-4 text-section">Components and states</h2>
        <StatesRows />
      </main>
    </div>
  );
}
