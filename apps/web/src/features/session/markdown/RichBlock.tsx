import {
  Component,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type LazyExoticComponent,
  type ReactNode,
  type RefObject,
} from 'react';
import { cx } from '../../../ui/cx';
import { CodeBlock } from './CodeBlock';

/** Where a rich view stands: its library or drawing in progress, drawn, or refused. */
export type RichState = 'loading' | 'ready' | 'failed';

/** Props every rich view takes. */
export interface RichViewProps {
  /** Text of the code block, already known to be within the view's size limit. */
  source: string;
  /**
   * Tells the block the drawing is on screen (`ready`) or cannot be made
   * (`failed`: the source is shown instead). A view takes no room before it
   * is ready, since the source is still on screen.
   */
  onState: (state: RichState) => void;
}

/** Props of {@link RichBlock}. */
export interface RichBlockProps {
  /** What the view draws, for its messages: "diagram", "map", "3D model", "formula". */
  what: string;
  /** Text of the code block. */
  source: string;
  /** Language of the code block, for its source view. */
  info: string;
  /** Longest source the view accepts; a longer one stays a code block. */
  maxLength: number;
  /** The view, in its own lazy chunk. */
  View: LazyExoticComponent<ComponentType<RichViewProps>>;
}

/** Catches a view that throws while rendering: the block falls back to its source. */
class ViewBoundary extends Component<
  { onError: () => void; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  /**
   * Stops drawing the view that threw.
   * @returns The failed state.
   */
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  /** Tells the block, which shows the source. */
  override componentDidCatch(): void {
    this.props.onError();
  }

  /**
   * Draws the view until it throws.
   * @returns The children, or nothing after a failure.
   */
  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

/**
 * Waits until an element is near the viewport, so that a long document
 * loads a heavy view (and takes a WebGL context) only for what is read.
 *
 * @returns The element's ref and whether it came near once.
 */
function useNearViewport(): [RefObject<HTMLDivElement | null>, boolean] {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const element = ref.current;
    if (near || element === null) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: '600px' },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [near]);
  return [ref, near];
}

/**
 * A code block whose content has a drawing (a diagram, a map, a 3D model, a
 * formula). The source stays readable as the code block it is while the
 * view's chunk loads, while it draws, and for good when it fails or the
 * source is over the view's limit; once drawn, a button switches between
 * the drawing and its source.
 *
 * @param props - Source, language, limit and the lazy view.
 * @returns The block.
 */
export function RichBlock({ what, source, info, maxLength, View }: RichBlockProps) {
  const [state, setState] = useState<RichState>(() =>
    source.length > maxLength ? 'failed' : 'loading',
  );
  const [showSource, setShowSource] = useState(false);
  const [ref, near] = useNearViewport();
  // A new source is a new drawing.
  const [drawn, setDrawn] = useState(source);
  if (drawn !== source) {
    setDrawn(source);
    setState(source.length > maxLength ? 'failed' : 'loading');
  }
  const tooLong = source.length > maxLength;
  return (
    <div ref={ref} className="max-w-full min-w-0" data-rich={state}>
      {near && state !== 'failed' && (
        // Kept mounted under the source: a map or a WebGL scene is not rebuilt.
        <div className={cx(showSource && 'hidden')}>
          <ViewBoundary
            onError={() => {
              setState('failed');
            }}
          >
            <Suspense fallback={null}>
              <View source={source} onState={setState} />
            </Suspense>
          </ViewBoundary>
        </div>
      )}
      {(showSource || state !== 'ready') && <CodeBlock text={source} info={info} />}
      {state === 'failed' && (
        <p className="m-0 mt-1 text-meta text-ink-3">
          {tooLong
            ? `Too large to draw as a ${what}: its source is shown.`
            : `The ${what} could not be drawn: its source is shown.`}
        </p>
      )}
      {state === 'ready' && (
        <div className="mt-1 flex justify-end">
          <button
            type="button"
            aria-pressed={showSource}
            className="hov rounded-control border-0 bg-transparent px-1.5 py-0.5 text-meta text-ink-3 mobile:min-h-10 mobile:px-3"
            onClick={() => {
              setShowSource((shown) => !shown);
            }}
          >
            {showSource ? `Show ${what}` : 'Show source'}
          </button>
        </div>
      )}
    </div>
  );
}
