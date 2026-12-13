import type { KeyboardEvent } from 'react';
import { errorMessage } from '../../lib/http';
import { environmentErrorCode, isMissingRoute } from './api';

/** Look of the value fields: the code font, the mockup's textarea. */
export const VALUE_FIELD =
  'mono block w-full resize-y rounded-control border bg-surface px-3.5 py-3 text-code text-ink outline-0 placeholder:font-ui placeholder:text-ink-3';

/**
 * Message of a refused environment change.
 *
 * @param error - The error.
 * @returns What to show (the server's messages never quote a value).
 */
export function environmentMessage(error: unknown): string {
  const code = environmentErrorCode(error);
  if (code === 'limit_reached') return `Limit reached: ${errorMessage(error)}`;
  if (code === 'encryption_key_missing') {
    return 'This server has no encryption key (ORCH_ENVIRONMENT_KEY), so it cannot store values.';
  }
  if (isMissingRoute(error)) return 'This server does not store environment variables yet.';
  return errorMessage(error);
}

/**
 * Tells whether a refused change means the server has no encryption key.
 *
 * @param error - The error.
 * @returns True for `encryption_key_missing`: the form then shows how to set the key.
 */
export function isKeyMissing(error: unknown): boolean {
  return environmentErrorCode(error) === 'encryption_key_missing';
}

/**
 * Handles Escape inside a form, cancelling it when a save is idle.
 *
 * @param onCancel - Closes the form.
 * @param pending - Whether a request is being submitted.
 * @returns The keydown handler.
 */
export function escapeCancels(onCancel: () => void, pending: boolean) {
  return (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (!pending) onCancel();
  };
}
