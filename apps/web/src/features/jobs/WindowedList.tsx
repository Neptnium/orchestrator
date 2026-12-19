import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

/** Rows rendered above and below the visible part, so fast scrolling shows no gap. */
const OVERSCAN_PX = 480;

/** Props of {@link WindowedList}. */
export interface WindowedListProps<T> {
  /** Items in display order. */
  items: readonly T[];
  /** Fixed height of an item, in pixels. */
  heightOf: (item: T) => number;
  /** Stable key of an item. */
  keyOf: (item: T) => string;
  /** Renders one item; it is absolutely positioned at its offset. */
  render: (item: T) => ReactNode;
  /** Accessible name of the list. */
  label: string;
  /** Height used before the container is measured (tests, first paint). */
  initialHeight?: number;
}

/**
 * A scrolling list that mounts only the items near the viewport: items have
 * fixed heights, so offsets are a prefix sum and the visible slice is found
 * by binary search. A thousand rows cost a few dozen DOM nodes.
 *
 * @param props - Items, their heights and renderer.
 * @returns The list.
 */
export function WindowedList<T>({
  items,
  heightOf,
  keyOf,
  render,
  label,
  initialHeight = 800,
}: WindowedListProps<T>) {
  const container = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: initialHeight });
  const offsets = useMemo(() => {
    const result = [0];
    for (const item of items) result.push((result.at(-1) ?? 0) + heightOf(item));
    return result;
  }, [items, heightOf]);
  const total = offsets.at(-1) ?? 0;

  useLayoutEffect(() => {
    const element = container.current;
    if (element === null) return;
    const measure = () => {
      setView({ top: element.scrollTop, height: element.clientHeight || initialHeight });
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [initialHeight]);

  useEffect(() => {
    const element = container.current;
    if (element === null) return;
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        setView((current) => ({ ...current, top: element.scrollTop }));
      });
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener('scroll', onScroll);
    };
  }, []);

  const first = Math.max(0, lowerBound(offsets, view.top - OVERSCAN_PX) - 1);
  const last = Math.min(items.length, lowerBound(offsets, view.top + view.height + OVERSCAN_PX));
  const visible = items.slice(first, last);

  return (
    <div
      ref={container}
      role="list"
      aria-label={label}
      className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain"
    >
      <div style={{ height: total }} className="relative w-full">
        {visible.map((item, index) => {
          const position = first + index;
          return (
            <div
              key={keyOf(item)}
              role="listitem"
              aria-setsize={items.length}
              aria-posinset={position + 1}
              className="absolute inset-x-0"
              style={{ top: offsets[position], height: heightOf(item) }}
            >
              {render(item)}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Index of the first offset at or above a value.
 * @param offsets - Increasing prefix sums.
 * @param value - Pixel position.
 * @returns The index, between 0 and the offsets' length.
 */
function lowerBound(offsets: readonly number[], value: number): number {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((offsets[middle] ?? 0) < value) low = middle + 1;
    else high = middle;
  }
  return low;
}
