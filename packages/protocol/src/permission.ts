import type { EventPayload } from './events.js';

/** An option offered by a permission request. */
export type PermissionOption = EventPayload<'permission.requested'>['options'][number];

/** The user's decision on a permission request. */
export type PermissionDecisionKind = 'allow' | 'deny';

/** The authoritative outcome of a permission answer. */
export interface PermissionChoice {
  /** The decision that takes effect. */
  decision: PermissionDecisionKind;
  /** The option given to the agent, always of a kind that agrees with `decision`, or null. */
  optionId: string | null;
  /** True when the answer was contradictory or impossible and was resolved to deny. */
  mismatch: boolean;
}

/**
 * Tells whether an option kind agrees with a decision.
 *
 * @param kind - Option kind (`allow_once`, `allow_always`, `reject_once`, `reject_always`).
 * @param decision - Decision.
 * @returns True when an allow decision has an `allow_*` option, or a deny a `reject_*` one.
 */
export function optionMatchesDecision(
  kind: PermissionOption['kind'],
  decision: PermissionDecisionKind,
): boolean {
  return kind.startsWith(decision === 'allow' ? 'allow_' : 'reject_');
}

/**
 * Turns a permission answer into one authoritative choice.
 *
 * @remarks
 * The decision and the option are two fields that could disagree (a deny
 * carrying an allow option). Every layer (server, runner, drivers) uses this
 * function, so they agree on one rule: an explicit option must exist and
 * agree with the decision; anything else resolves to deny. Failing closed
 * means a contradictory or tampered answer can never let an action through.
 *
 * Without an explicit option, a one-time option (`allow_once`,
 * `reject_once`) is preferred, then the first of the decided kind: a plain
 * "allow" never grants more than this one action when the agent offers a
 * way to do only that. (Claude Code lists "use auto mode" first when asking
 * to leave plan mode.)
 *
 * @param options - The request's options.
 * @param decision - The decision given.
 * @param optionId - The option given, or null to pick one of the decided kind.
 * @returns The choice that takes effect.
 */
export function choosePermissionOption(
  options: readonly Pick<PermissionOption, 'optionId' | 'kind'>[],
  decision: PermissionDecisionKind,
  optionId: string | null,
): PermissionChoice {
  const pick = (wanted: PermissionDecisionKind) =>
    options.find((option) => option.kind === (wanted === 'allow' ? 'allow_once' : 'reject_once')) ??
    options.find((option) => optionMatchesDecision(option.kind, wanted));
  const deny = (mismatch: boolean): PermissionChoice => ({
    decision: 'deny',
    optionId: pick('deny')?.optionId ?? null,
    mismatch,
  });
  if (optionId !== null) {
    const option = options.find((candidate) => candidate.optionId === optionId);
    if (option === undefined || !optionMatchesDecision(option.kind, decision)) return deny(true);
    return { decision, optionId, mismatch: false };
  }
  if (decision === 'deny') return deny(false);
  const allow = pick('allow');
  return allow === undefined
    ? deny(true)
    : { decision: 'allow', optionId: allow.optionId, mismatch: false };
}
