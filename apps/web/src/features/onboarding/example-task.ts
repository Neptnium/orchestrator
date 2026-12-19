import { useLocation } from '@tanstack/react-router';

declare module '@tanstack/react-router' {
  interface HistoryState {
    /** Open New Chat with the editable first-task example. */
    onboardingExample?: true;
  }
}

/** Editable example for the first task, offered as a regular chat draft. */
export const EXAMPLE_TASK = 'Help me write a short checklist for reviewing a pull request.';

/**
 * Reads the example attached to this navigation entry.
 * @returns The example draft, or an empty string for other New Chat entry points.
 */
export function useOnboardingExample() {
  return useLocation({
    select: (location) => (location.state.onboardingExample === true ? EXAMPLE_TASK : ''),
  });
}
