import {
  ONBOARDING_DISMISS_PATH,
  ONBOARDING_PATH,
  OnboardingDismissalSchema,
  OnboardingReadinessSchema,
  type OnboardingReadiness,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { apiJson } from '../../lib/http';
import { meQuery } from '../auth/queries';
import { useProjectDialog } from '../projects/project-dialogs';

function finished(readiness: OnboardingReadiness | undefined): boolean {
  return (
    readiness !== undefined &&
    (readiness.dismissed || Object.values(readiness.steps).every(({ status }) => status === 'done'))
  );
}

const readinessKey = (userId?: string, organizationId?: string) =>
  ['onboarding', userId, organizationId] as const;

/**
 * Reads the Home funnel state and refreshes it when the project dialog closes.
 * @returns The readiness query for the signed-in user and organization.
 */
export function useOnboardingReadiness() {
  const { data: user } = useQuery(meQuery());
  const creating = useProjectDialog()?.kind === 'create-project';
  const wasCreating = useRef(false);
  const readiness = useQuery({
    queryKey: readinessKey(user?.id, user?.currentOrganization?.id),
    queryFn: ({ signal }) =>
      apiJson('GET', ONBOARDING_PATH, OnboardingReadinessSchema, undefined, signal),
    staleTime: ({ state }) => (finished(state.data) ? Infinity : 0),
  });
  const { data, refetch } = readiness;
  useEffect(() => {
    if (wasCreating.current && !creating && !finished(data)) {
      void refetch({ cancelRefetch: true });
    }
    wasCreating.current = creating;
  }, [creating, data, refetch]);
  return readiness;
}

/**
 * Persists this user's dismissal and updates the Home query on success.
 * @param onDismiss - Moves focus back to the remaining Home action.
 * @returns The dismissal mutation.
 */
export function useDismissOnboarding(onDismiss: () => void) {
  const { data: user } = useQuery(meQuery());
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => apiJson('POST', ONBOARDING_DISMISS_PATH, OnboardingDismissalSchema, {}),
    onSuccess: async () => {
      const queryKey = readinessKey(user?.id, user?.currentOrganization?.id);
      await client.cancelQueries({ queryKey, exact: true });
      client.setQueryData<OnboardingReadiness>(queryKey, { dismissed: true });
      onDismiss();
    },
  });
}
