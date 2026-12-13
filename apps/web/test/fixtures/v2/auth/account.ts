import { MeSchema, type Me } from '@app/protocol';
import { fixtureId } from '../shared/ids.ts';

/**
 * The signed-in user of every V2 sample (SPEC.md: never a real address), an
 * admin like the only account of a server (docs/protocol.md, "Source
 * control", "Who manages them").
 */
export const account: Me = MeSchema.parse({
  id: fixtureId(1, 1),
  email: 'you@example.com',
  admin: true,
});
