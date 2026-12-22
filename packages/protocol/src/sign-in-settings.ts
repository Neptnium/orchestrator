import { z } from 'zod';
import { installationSettingFieldSchema } from './agents-settings.js';

/** Admin endpoint of the "Sign-in" settings: how long a login lasts. */
export const SIGN_IN_SETTINGS_PATH = '/api/settings/sign-in';

/** Browser page of the "Sign-in" settings: login lifetime and single sign-on. */
export const SIGN_IN_SETTINGS_PAGE_PATH = '/settings/sign-in';

/**
 * The longest login an administrator can set in the app: one year, in hours.
 * A longer value imported from `ORCH_SESSION_TTL_HOURS` is kept as it is.
 */
export const MAX_SIGN_IN_SESSION_HOURS = 24 * 365;

/** The "Sign-in" settings as `GET /api/settings/sign-in` returns them. */
export const SignInSettingsSchema = z.object({
  /** Hours a login lasts before its owner signs in again. */
  sessionHours: installationSettingFieldSchema('signIn.sessionHours'),
});

/** Parsed {@link SignInSettingsSchema}. */
export type SignInSettings = z.infer<typeof SignInSettingsSchema>;

/**
 * The body of `PATCH /api/settings/sign-in`. `null` puts the login lifetime
 * back to its default. Logins already open keep the expiry they got.
 */
export const SignInSettingsUpdateSchema = z.strictObject({
  sessionHours: z.int().min(1).max(MAX_SIGN_IN_SESSION_HOURS).nullable(),
});

/** Parsed {@link SignInSettingsUpdateSchema}. */
export type SignInSettingsUpdate = z.infer<typeof SignInSettingsUpdateSchema>;
