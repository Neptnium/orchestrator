import { MAX_ARTIFACT_QUOTE_LENGTH, type ArtifactAnchor } from '@app/protocol';
import { useState, type PointerEvent } from 'react';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';

type LineAnchor = Extract<ArtifactAnchor, { kind: 'lines' }>;
type ImageAnchor = Extract<ArtifactAnchor, { kind: 'image' }>;
type Point = Pick<ImageAnchor, 'x' | 'y'>;

/**
 * Shows an excerpt with keyboard- and touch-accessible line selection.
 * @param props - Excerpt, highlighted range and selection callback.
 * @returns The line-numbered preview.
 */
export function SelectableLines({
  content,
  active,
  onSelect,
}: {
  content: string;
  active: ArtifactAnchor;
  onSelect: (anchor: LineAnchor) => void;
}) {
  const [first, setFirst] = useState<number>();
  const lines = content.split(/\r?\n/);
  function select(index: number) {
    const startLine =
      first !== undefined &&
      active.kind === 'lines' &&
      active.start === first + 1 &&
      active.end === first + 1
        ? first
        : undefined;
    const start = Math.min(startLine ?? index, index);
    const end = Math.max(startLine ?? index, index);
    const quote = lines
      .slice(start, end + 1)
      .join('\n')
      .slice(0, MAX_ARTIFACT_QUOTE_LENGTH);
    onSelect({ kind: 'lines', start: start + 1, end: end + 1, quote });
    setFirst(startLine === undefined ? index : undefined);
  }

  return (
    <div className="w-full min-w-0">
      <p className="border-b border-line px-3 py-1.5 text-meta text-ink-3">
        Select a line number, then another to extend the range.
      </p>
      <pre className="mono m-0 max-h-[42svh] overflow-auto py-2 text-secondary">
        {lines.map((line, index) => {
          const number = index + 1;
          const selected =
            active.kind === 'lines' && active.start <= number && active.end >= number;
          return (
            <span key={index} className={cx('flex items-start px-2', selected && 'bg-surface-2')}>
              <Button
                size="xs"
                touchTarget
                aria-label={`Select line ${number}`}
                aria-pressed={selected}
                onClick={() => {
                  select(index);
                }}
                className="min-w-10 text-ink-3"
              >
                {number}
              </Button>
              <span className="min-w-0 py-0.5 whitespace-pre-wrap [overflow-wrap:anywhere]">
                {line}
              </span>
            </span>
          );
        })}
      </pre>
    </div>
  );
}

function pointOf(event: PointerEvent<HTMLButtonElement>): Point {
  const rect = event.currentTarget.getBoundingClientRect();
  const fraction = (offset: number, length: number) =>
    length > 0 ? Math.max(0, Math.min(1, offset / length)) : 0;
  return {
    x: fraction(event.clientX - rect.left, rect.width),
    y: fraction(event.clientY - rect.top, rect.height),
  };
}

function imageAnchor(from: Point, to: Point): ImageAnchor {
  if (Math.abs(to.x - from.x) < 0.015 || Math.abs(to.y - from.y) < 0.015) {
    return { kind: 'image', ...to };
  }
  return {
    kind: 'image',
    x: Math.min(from.x, to.x),
    y: Math.min(from.y, to.y),
    region: { right: Math.max(from.x, to.x), bottom: Math.max(from.y, to.y) },
  };
}

function ImageMarker({ anchor }: { anchor: ImageAnchor }) {
  const position = { left: `${anchor.x * 100}%`, top: `${anchor.y * 100}%` };
  const region = anchor.region;
  return region === undefined ? (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute size-3 -translate-1/2 rounded-full border-2 border-accent bg-surface"
      style={position}
    />
  ) : (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute border-2 border-accent"
      style={{
        ...position,
        width: `${(region.right - anchor.x) * 100}%`,
        height: `${(region.bottom - anchor.y) * 100}%`,
      }}
    />
  );
}

/**
 * Selects a point or region using image-relative coordinates.
 * @param props - Image URL, label, highlighted selection and callback.
 * @returns The selectable image.
 */
export function SelectableImage({
  src,
  name,
  active,
  onSelect,
}: {
  src: string;
  name: string;
  active: ArtifactAnchor;
  onSelect: (anchor: ImageAnchor) => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [start, setStart] = useState<Point>();
  const [draft, setDraft] = useState<ImageAnchor>();
  const [keyboard, setKeyboard] = useState<Point>({ x: 0.5, y: 0.5 });
  const [keyboardStart, setKeyboardStart] = useState<Point>();
  const marker = draft ?? (active.kind === 'image' ? active : undefined);

  if (failed)
    return (
      <p role="status" className="p-4 text-secondary text-ink-3">
        Image preview unavailable.
      </p>
    );
  return (
    <div className="grid w-full min-w-0 justify-items-center gap-2 p-2">
      {loaded ? (
        <p className="text-meta text-ink-3">
          Click a point or drag a region. With a keyboard, use arrow keys and press Enter to select
          a point, or Space at opposite corners to select a region.
        </p>
      ) : (
        <p role="status" className="text-meta text-ink-3">
          Loading image…
        </p>
      )}
      <Button
        aria-label={`Select a point or region on ${name}`}
        disabled={!loaded}
        className="relative block h-auto max-w-full touch-none cursor-crosshair overflow-hidden p-0"
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          setStart(pointOf(event));
        }}
        onPointerMove={(event) => {
          if (start !== undefined) setDraft(imageAnchor(start, pointOf(event)));
        }}
        onPointerUp={(event) => {
          if (start === undefined || !event.isPrimary) return;
          onSelect(imageAnchor(start, pointOf(event)));
          setStart(undefined);
          setDraft(undefined);
        }}
        onPointerCancel={() => {
          setStart(undefined);
          setDraft(undefined);
        }}
        onBlur={() => {
          setKeyboardStart(undefined);
          setDraft(undefined);
        }}
        onClick={(event) => {
          if (event.detail === 0) onSelect({ kind: 'image', ...keyboard });
        }}
        onKeyDown={(event) => {
          const offset = {
            ArrowLeft: [-0.05, 0],
            ArrowRight: [0.05, 0],
            ArrowUp: [0, -0.05],
            ArrowDown: [0, 0.05],
          }[event.key];
          if (event.key === ' ') {
            event.preventDefault();
            if (keyboardStart === undefined) setKeyboardStart(keyboard);
            else {
              onSelect(imageAnchor(keyboardStart, keyboard));
              setKeyboardStart(undefined);
              setDraft(undefined);
            }
          } else if (offset !== undefined) {
            event.preventDefault();
            const point = {
              x: Math.max(0, Math.min(1, keyboard.x + (offset[0] ?? 0))),
              y: Math.max(0, Math.min(1, keyboard.y + (offset[1] ?? 0))),
            };
            setKeyboard(point);
            setDraft(imageAnchor(keyboardStart ?? point, point));
          }
        }}
      >
        <img
          src={src}
          alt={name}
          draggable={false}
          className="block h-auto max-h-[42svh] w-auto max-w-full"
          onLoad={() => {
            setLoaded(true);
          }}
          onError={() => {
            setFailed(true);
          }}
        />
        {marker && <ImageMarker anchor={marker} />}
      </Button>
    </div>
  );
}
