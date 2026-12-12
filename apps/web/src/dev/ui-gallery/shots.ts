import type { ShotGroup } from '../../../scripts/shots';

export default [
  {
    order: 10,
    shots: [
      {
        name: 'foundations',
        route: '/dev/ui',
        waitFor: 'text=Components and states',
        mockup: 'V2Foundations.html',
      },
    ],
  },
] satisfies readonly ShotGroup[];
