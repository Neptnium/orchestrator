import type { ShotGroup } from '../../../scripts/shots';

export default [
  {
    order: 81,
    shots: [
      {
        name: 'artifact-catalog',
        route: '/artifact-catalog',
        waitFor: 'button[aria-label="Preview triage.md"]',
      },
      {
        name: 'artifact-catalog-preview',
        route: '/artifact-catalog',
        clicks: ['button[aria-label="Preview triage.md"]'],
        waitForAfter: '[role="dialog"] pre',
      },
      {
        name: 'artifact-catalog-empty',
        route: '/artifact-catalog',
        mock: { catalogArtifacts: [] },
      },
      {
        name: 'artifact-catalog-error',
        route: '/artifact-catalog',
        mock: { catalogStatus: 'error' },
      },
    ],
  },
] satisfies ShotGroup[];
