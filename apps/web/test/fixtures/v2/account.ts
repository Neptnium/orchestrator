import type { Me } from '@app/protocol';
import { fixtureId } from './ids.ts';

/** The signed-in user of every V2 sample (SPEC.md: never a real address). */
export const account = {
  id: fixtureId(1, 1),
  email: 'you@example.com',
} satisfies Me;
