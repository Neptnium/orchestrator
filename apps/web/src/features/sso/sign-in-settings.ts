import {
  SIGN_IN_SETTINGS_PATH,
  type SignInSettings,
  SignInSettingsSchema,
  type SignInSettingsUpdate,
} from '@app/protocol';
import { queryOptions } from '@tanstack/react-query';
import { apiJson } from '../../lib/http';

/** Query key of the "Sign-in" installation settings. */
export const signInSettingsKey = ['settings', 'sign-in'] as const;

/**
 * Query of the sign-in settings (how long a login lasts), for admins.
 *
 * @returns Query options for `GET /api/settings/sign-in`.
 */
export function signInSettingsQuery() {
  return queryOptions({
    queryKey: signInSettingsKey,
    queryFn: ({ signal }) =>
      apiJson('GET', SIGN_IN_SETTINGS_PATH, SignInSettingsSchema, undefined, signal),
  });
}

/**
 * `PATCH /api/settings/sign-in`: changes the login lifetime; `null` resets it.
 *
 * @param update - The new lifetime in hours, or null.
 * @returns The settings after the change.
 * @throws ApiRequestError when the server refuses the change.
 */
export function updateSignInSettings(update: SignInSettingsUpdate): Promise<SignInSettings> {
  return apiJson('PATCH', SIGN_IN_SETTINGS_PATH, SignInSettingsSchema, update);
}

/** The units "Stay signed in for" is typed in. */
export type LifetimeUnit = 'days' | 'hours';

/**
 * Splits a lifetime in hours into the number and unit it is shown with:
 * whole days in days, anything else in hours.
 *
 * @param hours - The lifetime.
 * @returns The amount and its unit.
 */
export function lifetimeParts(hours: number): { amount: number; unit: LifetimeUnit } {
  return hours % 24 === 0 ? { amount: hours / 24, unit: 'days' } : { amount: hours, unit: 'hours' };
}

/**
 * Writes a lifetime in words: "30 days", "1 day", "36 hours".
 *
 * @param hours - The lifetime.
 * @returns The text.
 */
export function lifetimeText(hours: number): string {
  const { amount, unit } = lifetimeParts(hours);
  return `${amount.toString()} ${amount === 1 ? unit.slice(0, -1) : unit}`;
}
