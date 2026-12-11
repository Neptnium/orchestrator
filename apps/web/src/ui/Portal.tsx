import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** Props of {@link Portal}. */
export interface PortalProps {
  /** Overlay content. */
  children: ReactNode;
}

/** Attribute marking the wrapper of each overlay layer (see {@link Portal}). */
export const LAYER_ATTRIBUTE = 'data-v2-layer';

/**
 * Renders overlays at the end of `document.body`, inside a `.v2` wrapper so
 * they get the V2 base styles (font, ink, focus outline) wherever they open.
 * The wrapper carries {@link LAYER_ATTRIBUTE}, so a modal can tell an overlay
 * opened from inside it (a menu) from the page behind.
 *
 * @param props - Overlay content.
 * @returns The portal.
 */
export function Portal({ children }: PortalProps) {
  return createPortal(
    <div className="v2" {...{ [LAYER_ATTRIBUTE]: '' }}>
      {children}
    </div>,
    document.body,
  );
}
