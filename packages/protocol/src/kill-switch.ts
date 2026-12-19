import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common.js';

/**
 * Audit actions of the organization kill switch: an admin engaged it (every
 * agent of the organization stops) or lifted it (new turns are admitted again).
 */
export const KILL_SWITCH_AUDIT_ACTIONS = [
  'organization.kill_switch.engage',
  'organization.kill_switch.lift',
] as const;

/** Longest reason an admin may give when engaging the kill switch, in characters. */
export const MAX_KILL_SWITCH_REASON_LENGTH = 500;

/**
 * `code` of the API error returned while the kill switch is on: by turn
 * admission (409, the runner keeps the prompt queued), and by session
 * creation, automation launches and sandbox wakes (429).
 */
export const KILL_SWITCH_ERROR_CODE = 'kill_switch_engaged';

/** Schema of the account that engaged or lifted the kill switch, as shown to members. */
export const KillSwitchActorSchema = z.object({
  /** Account id, or null once the account was deleted. */
  id: IdSchema.nullable(),
  /** Display name recorded at the time of the action, kept if the account goes. */
  name: z.string(),
});

/** Who engaged or lifted the kill switch. */
export type KillSwitchActor = z.infer<typeof KillSwitchActorSchema>;

/**
 * Schema of an organization's kill switch state.
 *
 * @remarks
 * `engaged` is true from the moment an admin engages it until an admin lifts
 * it. `settling` is true while the server is still stopping work: turns not
 * yet interrupted or sandboxes not yet suspended. The last lift is kept so
 * the banner can say who resumed agents.
 */
export const KillSwitchStateSchema = z.object({
  organizationId: IdSchema,
  engaged: z.boolean(),
  /** When it was last engaged, or null if it never was. */
  engagedAt: TimestampSchema.nullable(),
  /** Who last engaged it. */
  engagedBy: KillSwitchActorSchema.nullable(),
  /** Reason given when it was last engaged. */
  reason: z.string().nullable(),
  /** When it was last lifted, or null while engaged or if it never was. */
  liftedAt: TimestampSchema.nullable(),
  /** Who last lifted it. */
  liftedBy: KillSwitchActorSchema.nullable(),
  /** True while engaged and work is still being stopped. */
  settling: z.boolean(),
});

/** An organization's kill switch state, see {@link KillSwitchStateSchema}. */
export type KillSwitchState = z.infer<typeof KillSwitchStateSchema>;

/** Schema of what engaging the kill switch would stop now (the confirmation dialog's counts). */
export const KillSwitchImpactSchema = z.object({
  /** Sessions of the organization with a running turn (or one waiting for a permission). */
  runningTurns: z.number().int().nonnegative(),
  /** Sandboxes of the organization with live compute. */
  liveSandboxes: z.number().int().nonnegative(),
  /** Enabled automations with a schedule or an event trigger. */
  activeAutomations: z.number().int().nonnegative(),
});

/** What engaging the kill switch would stop now. */
export type KillSwitchImpact = z.infer<typeof KillSwitchImpactSchema>;

/** Schema of the body that engages the kill switch. */
export const EngageKillSwitchRequestSchema = z.object({
  /** The organization's name, typed by the admin; compared after trimming. */
  confirmName: z.string().max(200),
  /** Optional reason shown to every member and in refusals. */
  reason: z
    .string()
    .trim()
    .max(MAX_KILL_SWITCH_REASON_LENGTH)
    .transform((value) => (value === '' ? null : value))
    .nullable()
    .default(null),
});

/** The body that engages the kill switch. */
export type EngageKillSwitchRequest = z.input<typeof EngageKillSwitchRequestSchema>;

/**
 * Path of an organization's kill switch: `GET` reads it, `POST` engages it,
 * `DELETE` lifts it.
 *
 * @param organizationId - Organization.
 * @returns The path.
 */
export function killSwitchPath(organizationId: string): string {
  return `/api/organizations/${organizationId}/kill-switch`;
}

/**
 * Path of what engaging an organization's kill switch would stop now.
 *
 * @param organizationId - Organization.
 * @returns The path.
 */
export function killSwitchImpactPath(organizationId: string): string {
  return `${killSwitchPath(organizationId)}/impact`;
}

/**
 * Formats a timestamp as `YYYY-MM-DD HH:MM UTC`, the server's refusal format.
 *
 * @param at - ISO timestamp.
 * @returns The text.
 */
function utcMinute(at: string): string {
  const iso = new Date(at).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/**
 * The refusal text of work refused while the kill switch is on:
 * "Stopped by <admin> at <time>: <reason>", without the reason when none was given.
 *
 * @param engagedBy - Display name of the admin who engaged it.
 * @param engagedAt - When it was engaged (ISO timestamp).
 * @param reason - Reason given, or null.
 * @returns The message.
 */
export function killSwitchMessage(
  engagedBy: string,
  engagedAt: string,
  reason: string | null,
): string {
  const head = `Stopped by ${engagedBy} at ${utcMinute(engagedAt)}`;
  return reason === null ? head : `${head}: ${reason}`;
}
