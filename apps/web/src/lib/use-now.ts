import { useSyncExternalStore } from 'react';

/** Interval of the shared clock, in milliseconds. */
const TICK_MS = 1000;

/** Components listening to the clock. */
const listeners = new Set<() => void>();

/** Current time as last read by the clock. */
let current = Date.now();

/** The running interval, while at least one component listens. */
let timer: ReturnType<typeof setInterval> | undefined;

/** Reads the time and notifies every listener. */
function tick(): void {
  current = Date.now();
  for (const listener of listeners) listener();
}

/**
 * Subscribes to the shared clock; the first subscriber starts it, the last
 * one stops it.
 *
 * @param listener - Called on every tick.
 * @returns The unsubscribe function.
 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (timer === undefined) {
    current = Date.now();
    timer = setInterval(tick, TICK_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

/**
 * The current time for relative labels ("5m", "Thinking · 12s"), from one
 * clock shared by the whole page. Rendering stays pure (no `Date.now()` in
 * render), and a component re-renders only when the time rounded down to
 * `resolutionMs` changes.
 *
 * @param resolutionMs - Rounding step; 1000 by default, 60000 for minute labels.
 * @returns Milliseconds since the epoch, rounded down to the resolution.
 */
export function useNow(resolutionMs = TICK_MS): number {
  return useSyncExternalStore(
    subscribe,
    () => Math.floor(current / resolutionMs) * resolutionMs,
    () => Math.floor(current / resolutionMs) * resolutionMs,
  );
}
