import { z } from 'zod';

const action = z.enum(['create_project', 'source_control', 'agent_accounts', 'start_task']);

/** One ordered readiness step, with an action or an explanation of what is blocking it. */
export const OnboardingStepSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('done') }),
  z.object({ status: z.literal('next'), action }),
  z.object({ status: z.literal('blocked'), reason: z.string(), action: action.optional() }),
]);

/** One readiness step with its available action, if any. */
export type OnboardingStep = z.infer<typeof OnboardingStepSchema>;

/** Home onboarding readiness, or just the dismissal flag after the caller skips setup. */
export const OnboardingReadinessSchema = z.discriminatedUnion('dismissed', [
  z.object({ dismissed: z.literal(true) }),
  z.object({
    dismissed: z.literal(false),
    steps: z.object({
      project: OnboardingStepSchema,
      repository: OnboardingStepSchema,
      agent: OnboardingStepSchema,
      task: OnboardingStepSchema,
    }),
  }),
]);

/** Readiness derived from live state, with the caller's dismissal preference. */
export type OnboardingReadiness = z.infer<typeof OnboardingReadinessSchema>;

/** Acknowledgment of a saved dismissal. */
export const OnboardingDismissalSchema = z.object({ dismissed: z.literal(true) });
