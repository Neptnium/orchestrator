import type { ApprovalMode } from './agent.js';
import { TOOL_KINDS, type ToolKind } from './events.js';
import {
  choosePermissionOption,
  type PermissionChoice,
  type PermissionOption,
} from './permission.js';

/**
 * Tool kinds each approval mode lets through without asking.
 *
 * @remarks
 * `approve_for_me` allows what cannot change anything (`read`, `search`,
 * `think`). `auto` also allows edits and moves: they stay inside the
 * sandbox's workspace and git can undo them. Commands (`execute`), deletions,
 * network access (`fetch`) and anything unclassified (`other`, or a request
 * without a known tool call) are asked in both. `auto_approve` allows
 * everything, including requests without a tool kind.
 */
export const APPROVAL_MODE_ALLOWED_KINDS: Readonly<Record<ApprovalMode, readonly ToolKind[]>> = {
  approve_for_me: ['read', 'search', 'think'],
  auto: ['read', 'search', 'think', 'edit', 'move'],
  auto_approve: TOOL_KINDS,
};

/** What a permission request needs to be decided by an approval mode. */
export interface ApprovalRequest {
  /**
   * Kind of the tool call the request is about: the `kind` of the
   * `tool.call` whose `toolCallId` the request names. `null` when the
   * request names no tool call or one the runner has not seen.
   */
  toolKind: ToolKind | null;
  /** The request's options. */
  options: readonly Pick<PermissionOption, 'optionId' | 'kind'>[];
}

/**
 * Outcome of {@link decideApproval}: ask the user, or allow with a choice
 * produced by {@link choosePermissionOption}.
 */
export type ApprovalOutcome = { action: 'ask' } | { action: 'allow'; choice: PermissionChoice };

/**
 * Decides whether a permission request is asked to the user or allowed by
 * the session's approval mode.
 *
 * @remarks
 * Runs in the runner when the agent raises a request, before anything is
 * shown to the user. An allowed request is still recorded:
 * `permission.requested`, then at once `permission.resolved` with source
 * `approval_mode`.
 *
 * It composes with the shared permission rule instead of replacing it: an
 * allowed request goes through {@link choosePermissionOption} with the
 * request's one-time allow option, so the mode never grants more than this
 * one action. A request without an `allow_once` option (only
 * `allow_always`, or no allow at all) is asked, whatever the mode: a lasting
 * grant would outlive a later, stricter mode. A mode never denies on its
 * own: whatever it does not allow is asked.
 *
 * @param mode - The session's approval mode.
 * @param request - Tool kind and options of the request.
 * @returns `ask`, or `allow` with the authoritative choice.
 */
export function decideApproval(mode: ApprovalMode, request: ApprovalRequest): ApprovalOutcome {
  const allowedKind =
    mode === 'auto_approve' ||
    (request.toolKind !== null && APPROVAL_MODE_ALLOWED_KINDS[mode].includes(request.toolKind));
  if (!allowedKind) return { action: 'ask' };
  const once = request.options.find((option) => option.kind === 'allow_once');
  if (once === undefined) return { action: 'ask' };
  const choice = choosePermissionOption(request.options, 'allow', once.optionId);
  return choice.decision === 'allow' ? { action: 'allow', choice } : { action: 'ask' };
}
