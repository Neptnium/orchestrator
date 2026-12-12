import type { ShotGroup } from '../../../scripts/shots';

export default [
  {
    order: 20,
    shots: [{ name: 'login', route: '/login', authenticated: false, fullPage: false }],
  },
] satisfies readonly ShotGroup[];
