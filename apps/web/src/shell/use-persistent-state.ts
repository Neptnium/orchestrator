import { useCallback, useState } from 'react';

/** Prefix of the layout preferences kept in `localStorage`. */
const STORAGE_PREFIX = 'shell.';

/**
 * Reads a stored preference.
 *
 * @param key - Key without the prefix.
 * @returns The stored JSON value, or undefined when absent, unreadable or blocked.
 */
function read(key: string): unknown {
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + key);
    return raw === null ? undefined : (JSON.parse(raw) as unknown);
  } catch {
    return undefined;
  }
}

/**
 * Stores a preference; failures (private mode, quota) are ignored.
 *
 * @param key - Key without the prefix.
 * @param value - JSON value.
 */
function write(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
  } catch {
    // The preference only lasts for this page then.
  }
}

/**
 * State that survives reloads in `localStorage`, for layout preferences
 * (sidebar shown, side panel open, last panel tab). Never for data: the
 * server is the source of truth.
 *
 * @typeParam T - Value type.
 * @param key - Storage key, without the shell prefix.
 * @param initial - Value when nothing valid is stored.
 * @param isValid - Checks a stored value, so a stale or edited entry falls back to `initial`.
 * @returns The value and its setter.
 */
export function usePersistentState<T>(
  key: string,
  initial: T | (() => T),
  isValid: (value: unknown) => value is T,
): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    const stored = read(key);
    if (isValid(stored)) return stored;
    return typeof initial === 'function' ? (initial as () => T)() : initial;
  });
  const set = useCallback(
    (next: T) => {
      setValue(next);
      write(key, next);
    },
    [key],
  );
  return [value, set];
}

/**
 * Type guard of booleans, for {@link usePersistentState}.
 *
 * @param value - Stored value.
 * @returns True for `true` and `false`.
 */
export function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

/**
 * Type guard of strings, for {@link usePersistentState}.
 *
 * @param value - Stored value.
 * @returns True for strings.
 */
export function isString(value: unknown): value is string {
  return typeof value === 'string';
}
