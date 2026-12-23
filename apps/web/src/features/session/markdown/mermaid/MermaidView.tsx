import { DIAGRAM_FRAME_PATH } from '@app/protocol';
import mermaidScript from 'mermaid/dist/mermaid.min.js?url';
import { useEffect, useRef, useState } from 'react';
import { useAppTheme } from '../../../../ui/use-app-theme';
import type { RichViewProps } from '../RichBlock';

/** How long a diagram may take to draw before its frame is given up. */
export const DIAGRAM_TIMEOUT_MS = 20_000;
/** Largest size believed from the frame, in pixels either way. */
const MAX_DIAGRAM_SIDE = 20_000;

/**
 * Design tokens a diagram is drawn with (`--color-<name>` of theme.css), so
 * that it reads in both themes: surfaces and inks for shapes and text, the
 * status hues for the slices of a pie.
 */
export const DIAGRAM_TOKENS = [
  'panel',
  'surface',
  'surface-2',
  'surface-3',
  'ink',
  'ink-2',
  'ink-3',
  'on-light',
  'blue',
  'green',
  'orange',
  'violet',
  'pink',
  'red',
] as const;

/** A colour as theme.css writes one: hexadecimal, or `rgb()` / `rgba()` of numbers. */
const PLAIN_COLOR = /^(?:#[0-9a-f]{3,8}|rgba?\([\d\s.,%/]{1,40}\))$/i;

/**
 * The colours sent to the diagram frame: the value of each token, kept only
 * when it is a plain colour (the frame checks again). Nothing of a
 * diagram's text is in them.
 *
 * @param read - Gives the value of a custom property (`--color-ink`).
 * @returns Token name to colour; a token without a plain colour is left out,
 *   and the frame then keeps the library's own palette.
 */
export function diagramColors(read: (property: string) => string): Record<string, string> {
  const colors: Record<string, string> = {};
  for (const token of DIAGRAM_TOKENS) {
    const value = read(`--color-${token}`).trim();
    if (PLAIN_COLOR.test(value)) colors[token] = value;
  }
  return colors;
}

/** The size of a drawn diagram, as its frame says. */
interface DiagramSize {
  width: number;
  height: number;
}

/**
 * Reads an answer of the diagram frame: its size, or an error, for the
 * request in progress. Anything else is not an answer.
 *
 * @param data - What the message carried.
 * @param request - Number of the request in progress.
 * @returns The size, `failed`, or null when the message is to be ignored.
 */
export function diagramAnswer(data: unknown, request: number): DiagramSize | 'failed' | null {
  if (typeof data !== 'object' || data === null) return null;
  const { type, id, width, height } = data as Record<string, unknown>;
  if (id !== request) return null;
  if (type === 'error') return 'failed';
  if (
    type !== 'size' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !(width >= 1 && width <= MAX_DIAGRAM_SIDE) ||
    !(height >= 1 && height <= MAX_DIAGRAM_SIDE)
  )
    return null;
  return { width, height };
}

/** How long a changing text is left to settle before it is drawn (a diagram still streaming). */
const SETTLE_MS = 120;

/** Props of the frame of one theme. */
interface DiagramFrameProps extends RichViewProps {
  /** Dark colours. */
  dark: boolean;
}

function DiagramFrame({ source, onState, dark }: DiagramFrameProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [loaded, setLoaded] = useState(false);
  const [size, setSize] = useState<DiagramSize | null>(null);
  const [gone, setGone] = useState(false);

  // The frame's life: its first load, its answers, and its end.
  useEffect(() => {
    const element = frame.current;
    if (element === null) return;
    let loads = 0;
    const fail = (): void => {
      clearTimeout(timer.current);
      setGone(true);
      onState('failed');
    };
    const onLoad = (): void => {
      loads += 1;
      if (loads === 1) setLoaded(true);
      // Loaded again: the frame is no longer the page it was given.
      else fail();
    };
    const onMessage = (event: MessageEvent): void => {
      // From this frame's window, whose origin is opaque.
      if (event.source !== element.contentWindow || event.origin !== 'null') return;
      const answer = diagramAnswer(event.data, request.current);
      if (answer === null) return;
      if (answer === 'failed') {
        fail();
        return;
      }
      clearTimeout(timer.current);
      setSize(answer);
      onState('ready');
    };
    element.addEventListener('load', onLoad);
    window.addEventListener('message', onMessage);
    return () => {
      clearTimeout(timer.current);
      element.removeEventListener('load', onLoad);
      window.removeEventListener('message', onMessage);
    };
  }, [onState]);

  // Each text is one request; only the answer to the last one counts.
  useEffect(() => {
    const element = frame.current;
    if (!loaded || element === null) return;
    const settle = setTimeout(() => {
      // The application's tokens, as the theme in force computes them.
      const tokens = getComputedStyle(element);
      request.current += 1;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        setGone(true);
        onState('failed');
      }, DIAGRAM_TIMEOUT_MS);
      // An opaque origin cannot be named as a target: `*`, to a window that
      // loaded the frame page and has not loaded anything since.
      element.contentWindow?.postMessage(
        {
          type: 'render',
          id: request.current,
          text: source,
          script: new URL(mermaidScript, window.location.href).href,
          dark,
          colors: diagramColors((property) => tokens.getPropertyValue(property)),
        },
        '*',
      );
    }, SETTLE_MS);
    return () => {
      clearTimeout(settle);
    };
  }, [loaded, source, dark, onState]);

  if (gone) return null;
  return (
    <iframe
      ref={frame}
      src={DIAGRAM_FRAME_PATH}
      title="Diagram"
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      // Where the browser knows it: the frame's requests carry no cookie.
      {...{ credentialless: '' }}
      className="block w-full border-0 bg-transparent"
      style={
        size === null
          ? // No room before it is drawn: the source is still on screen.
            { height: 0 }
          : { maxWidth: size.width, aspectRatio: `${String(size.width)} / ${String(size.height)}` }
      }
    />
  );
}

/**
 * A Mermaid diagram, as the view of a `RichBlock`.
 *
 * @remarks
 * Mermaid never runs in the application's page. The diagram's text is
 * posted to the diagram frame (`public/diagram-frame.html`), a page with an
 * opaque origin (`sandbox="allow-scripts"`, and the same in its own policy)
 * and no network at all (`default-src 'none'`): whatever a diagram's text
 * makes Mermaid do, no script runs in the application's origin and nothing
 * is fetched. The frame answers with a size or an error and nothing else is
 * read from it: a message that does not come from this frame's window, or
 * is not exactly one of the two answers within bounds, is ignored. The
 * frame is given up (and the source shown) when it does not answer in
 * {@link DIAGRAM_TIMEOUT_MS}, and when it loads a second time, which only a
 * navigation away from the frame page can cause.
 *
 * @param props - The diagram's text and the state callback.
 * @returns The frame.
 */
export default function MermaidView({ source, onState }: RichViewProps) {
  const theme = useAppTheme();
  // A new theme is a new frame: the diagram is drawn again in its colours.
  return <DiagramFrame key={theme} source={source} onState={onState} dark={theme === 'dark'} />;
}
