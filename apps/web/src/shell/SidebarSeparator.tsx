import { useRef, type KeyboardEvent } from 'react';
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, useShellLayout } from './layout';

const RESIZE_STEP = 16;

/**
 * Focusable splitter at the desktop sidebar edge. Pointer capture keeps a drag
 * active outside the handle, and keyboard moves share the same width bounds.
 *
 * @param props - Id of the navigation landmark the splitter controls.
 * @returns The resize handle.
 */
export function SidebarSeparator({ sidebarId }: { sidebarId: string }) {
  const { sidebarWidth, setSidebarWidth } = useShellLayout();
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);

  function resize(width: number) {
    const next = Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)));
    setSidebarWidth(next);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    switch (event.key) {
      case 'ArrowLeft':
        resize(sidebarWidth - RESIZE_STEP);
        break;
      case 'ArrowRight':
        resize(sidebarWidth + RESIZE_STEP);
        break;
      case 'Home':
        resize(SIDEBAR_MIN_WIDTH);
        break;
      case 'End':
        resize(SIDEBAR_MAX_WIDTH);
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label="Resize sidebar"
      aria-controls={sidebarId}
      aria-orientation="vertical"
      aria-valuemin={SIDEBAR_MIN_WIDTH}
      aria-valuemax={SIDEBAR_MAX_WIDTH}
      aria-valuenow={sidebarWidth}
      aria-valuetext={`${sidebarWidth} pixels`}
      onKeyDown={onKeyDown}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current !== null) return;
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointerId: event.pointerId, x: event.clientX, width: sidebarWidth };
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start?.pointerId === event.pointerId) resize(start.width + event.clientX - start.x);
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.pointerId === event.pointerId) drag.current = null;
      }}
      className="group absolute inset-y-0 right-0 flex w-2 touch-none cursor-col-resize items-stretch justify-center select-none"
    >
      <span className="w-px bg-line group-hover:bg-ink-3 group-focus-visible:bg-ink-3 group-active:bg-ink-3" />
    </div>
  );
}
