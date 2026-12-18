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

/** A signed-in profile with long identity fields and an organization role. */
export const footerAccount = MeSchema.parse({
  ...account,
  displayName: 'Ada Lovelace, Platform Engineering Lead',
  email: 'ada.lovelace.platform-engineering@example.com',
  currentOrganization: {
    id: fixtureId(24, 1),
    slug: 'platform-studio',
    name: 'Platform Studio',
    role: 'owner',
  },
});
