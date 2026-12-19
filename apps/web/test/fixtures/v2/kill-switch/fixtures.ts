import {
  KillSwitchImpactSchema,
  KillSwitchStateSchema,
  MeSchema,
  type KillSwitchImpact,
  type KillSwitchState,
  type Me,
} from '@app/protocol';
import { footerAccount } from '../auth/account.ts';
import type { FixtureContribution } from '../contracts.ts';
import { json } from '../responses.ts';
import { fixtureId, fixtureTime } from '../shared/ids.ts';

/** Scenario of the current organization's kill switch. */
export type KillSwitchScenario = 'off' | 'engaged' | 'settling' | 'long' | 'lifted' | 'error';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** The organization's kill switch; `off` by default. */
    killSwitch?: KillSwitchScenario;
    /** What engaging would stop: the sample by default, or a failing count. */
    killSwitchImpact?: 'sample' | 'error';
  }
}

/** The organization of the kill switch samples (the footer account's). */
export const killSwitchOrganizationId = fixtureId(24, 1);

/** An owner of that organization: sees the button and "Resume agents". */
export const killSwitchOwner: Me = footerAccount;

/** A member of the same organization: sees the banner only. */
export const killSwitchMember: Me = MeSchema.parse({
  ...footerAccount,
  admin: false,
  currentOrganization: { ...footerAccount.currentOrganization, role: 'member' },
});

const admin = { id: fixtureId(1, 1), name: 'Ada Lovelace' };

/** A switch never engaged. */
export const killSwitchOff: KillSwitchState = KillSwitchStateSchema.parse({
  organizationId: killSwitchOrganizationId,
  engaged: false,
  engagedAt: null,
  engagedBy: null,
  reason: null,
  liftedAt: null,
  liftedBy: null,
  settling: false,
});

/** An engaged switch whose work is all stopped. */
export const killSwitchEngaged: KillSwitchState = KillSwitchStateSchema.parse({
  ...killSwitchOff,
  engaged: true,
  engagedAt: fixtureTime(95),
  engagedBy: admin,
  reason: 'A deploy key leaked in a public log: rotating it.',
});

/** Just engaged: turns are still being interrupted. */
export const killSwitchSettling: KillSwitchState = { ...killSwitchEngaged, settling: true };

/** Engaged with the longest reason and a long admin name. */
export const killSwitchLong: KillSwitchState = KillSwitchStateSchema.parse({
  ...killSwitchEngaged,
  engagedBy: { id: admin.id, name: 'Ada Lovelace, Platform Engineering Lead' },
  reason:
    `Runaway automation opened hundreds of pull requests overnight. ${'Investigating the trigger and the prompt that caused it before anything runs again. '.repeat(5)}`.slice(
      0,
      500,
    ),
});

/** Lifted after being engaged. */
export const killSwitchLifted: KillSwitchState = KillSwitchStateSchema.parse({
  ...killSwitchEngaged,
  engaged: false,
  liftedAt: fixtureTime(110),
  liftedBy: admin,
});

/** What engaging would stop in the sample organization. */
export const killSwitchImpact: KillSwitchImpact = KillSwitchImpactSchema.parse({
  runningTurns: 7,
  liveSandboxes: 5,
  activeAutomations: 3,
});

const states: Record<Exclude<KillSwitchScenario, 'error'>, KillSwitchState> = {
  off: killSwitchOff,
  engaged: killSwitchEngaged,
  settling: killSwitchSettling,
  long: killSwitchLong,
  lifted: killSwitchLifted,
};

const path = /^\/api\/organizations\/([^/]+)\/kill-switch$/;

export default {
  samples: [
    { name: 'kill switch off', schema: KillSwitchStateSchema, value: killSwitchOff },
    { name: 'kill switch engaged', schema: KillSwitchStateSchema, value: killSwitchEngaged },
    { name: 'kill switch settling', schema: KillSwitchStateSchema, value: killSwitchSettling },
    { name: 'kill switch long', schema: KillSwitchStateSchema, value: killSwitchLong },
    { name: 'kill switch lifted', schema: KillSwitchStateSchema, value: killSwitchLifted },
    { name: 'kill switch impact', schema: KillSwitchImpactSchema, value: killSwitchImpact },
    { name: 'kill switch member', schema: MeSchema, value: killSwitchMember },
  ],
  routes: [
    {
      method: 'GET',
      path,
      respond: (_request, options, [, id]) => {
        const scenario = options.killSwitch ?? 'off';
        if (scenario === 'error') return json(500, { message: 'Internal Server Error' });
        return json(200, { ...states[scenario], organizationId: id });
      },
    },
    {
      method: 'GET',
      path: /^\/api\/organizations\/[^/]+\/kill-switch\/impact$/,
      respond: (_request, options) =>
        options.killSwitchImpact === 'error'
          ? json(500, { message: 'Internal Server Error' })
          : json(200, killSwitchImpact),
    },
    {
      method: 'POST',
      path,
      respond: (request, _options, [, id]) => {
        const body = request.body as { reason?: string | null } | undefined;
        const reason = body?.reason?.trim() ?? '';
        return json(200, {
          ...killSwitchSettling,
          organizationId: id,
          reason: reason === '' ? null : reason,
        });
      },
      update: ({ status }) => (status === 200 ? { killSwitch: 'settling' } : {}),
    },
    {
      method: 'DELETE',
      path,
      respond: (_request, _options, [, id]) =>
        json(200, { ...killSwitchLifted, organizationId: id }),
      update: ({ status }) => (status === 200 ? { killSwitch: 'lifted' } : {}),
    },
  ],
} satisfies FixtureContribution;
