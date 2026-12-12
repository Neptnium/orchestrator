import type { FixtureContribution } from './contracts.ts';

/** Mock data and routes owned by features or shared by multiple features. */
export const fixtureContributions = Object.values(
  import.meta.glob<FixtureContribution>(
    ['./**/fixtures.ts', '../../../src/features/**/fixtures.ts'],
    {
      eager: true,
      import: 'default',
    },
  ),
);
