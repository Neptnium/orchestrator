import {
  ONBOARDING_DISMISS_PATH,
  ONBOARDING_PATH,
  OnboardingDismissalSchema,
  OnboardingReadinessSchema,
} from '@app/protocol';
import type { FixtureContribution } from '../../../test/fixtures/v2/contracts';
import { json } from '../../../test/fixtures/v2/responses';

const done = { status: 'done' } as const;
const waiting = { status: 'blocked', reason: 'Finish the previous steps first.' } as const;

/** Schema-checked responses used by the Home screenshots and behavior tests. */
export const onboardingSamples = {
  fresh: OnboardingReadinessSchema.parse({
    dismissed: false,
    steps: {
      project: { status: 'next', action: 'create_project' },
      repository: waiting,
      agent: waiting,
      task: waiting,
    },
  }),
  noRepository: OnboardingReadinessSchema.parse({
    dismissed: false,
    steps: {
      project: done,
      repository: {
        status: 'blocked',
        reason: 'Connect a Git host and grant access to a project repository.',
        action: 'source_control',
      },
      agent: waiting,
      task: waiting,
    },
  }),
  noAgent: OnboardingReadinessSchema.parse({
    dismissed: false,
    steps: {
      project: done,
      repository: done,
      agent: {
        status: 'blocked',
        reason: 'Connect an agent account so you can run a task.',
        action: 'agent_accounts',
      },
      task: waiting,
    },
  }),
  noProjectAccess: OnboardingReadinessSchema.parse({
    dismissed: false,
    steps: {
      project: {
        status: 'blocked',
        reason: 'Ask an organization owner or admin to give you access to a project.',
      },
      repository: waiting,
      agent: waiting,
      task: waiting,
    },
  }),
  ready: OnboardingReadinessSchema.parse({
    dismissed: false,
    steps: {
      project: done,
      repository: done,
      agent: done,
      task: { status: 'next', action: 'start_task' },
    },
  }),
  done: OnboardingReadinessSchema.parse({
    dismissed: false,
    steps: { project: done, repository: done, agent: done, task: done },
  }),
};

declare module '../../../test/fixtures/v2/contracts' {
  interface MockApiOptions {
    /** Home readiness scenario returned for the signed-in user. */
    onboarding?: keyof typeof onboardingSamples;
    /** Whether the signed-in user skipped onboarding. */
    onboardingDismissed?: boolean;
  }
}

export default {
  samples: Object.entries(onboardingSamples).map(([name, value]) => ({
    name: `onboarding ${name}`,
    schema: OnboardingReadinessSchema,
    value,
  })),
  routes: [
    {
      method: 'GET',
      path: ONBOARDING_PATH,
      respond: (_request, { onboarding = 'done', onboardingDismissed = false }) =>
        json(200, onboardingDismissed ? { dismissed: true } : onboardingSamples[onboarding]),
    },
    {
      method: 'POST',
      path: ONBOARDING_DISMISS_PATH,
      respond: () => json(200, OnboardingDismissalSchema.parse({ dismissed: true })),
      update: () => ({ onboardingDismissed: true }),
    },
  ],
} satisfies FixtureContribution;
