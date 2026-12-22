import {
  AGENT_OPTION_LABELS,
  AGENT_OPTION_NAMES,
  normalizeAgentOptions,
  type AgentDriverId,
  type AgentOptionName,
  type AgentOptions,
} from '@app/protocol';
import { useState } from 'react';
import { draftAgentOptions, resolveModel, type AgentChoice, type ModelList } from './catalog';

/*
 * The agent options of a form that creates a session (New chat, New task,
 * the Orchestrator home), kept to what the catalog offers now for the form's
 * model, with the line that says what was removed.
 */

/** What a form holds of its agent, as far as its options depend on it. */
export interface DraftAgent {
  /** The form's agent. */
  driver: AgentDriverId;
  /** The form's model; null: the driver's default. */
  model: string | null;
  /** The options the form holds, possibly chosen under another catalog or model. */
  agentOptions?: AgentOptions | undefined;
}

/** What {@link useDraftAgentOptions} gives a form. */
export interface DraftAgentOptions {
  /** The options to show and to send: only those the model takes now. */
  agentOptions: AgentOptions;
  /** One short line when an option was removed, else null. */
  removedNote: string | null;
}

/**
 * Says in one short line that options were removed from a form.
 *
 * @param names - The options removed, in picker order.
 * @param model - The model's name, as the picker shows it.
 * @returns For example "Fast mode and Ultracode removed: Sonnet 5.5 does not
 *   take them.", or null when nothing was removed.
 */
export function removedOptionsNote(
  names: readonly AgentOptionName[],
  model: string,
): string | null {
  if (names.length === 0) return null;
  const labels = names.map((name, index) => {
    const label = AGENT_OPTION_LABELS[name];
    // Sentence case: only the first word, and the product's own name, keep their capital.
    return index === 0 || name === 'ultracode' ? label : label.toLowerCase();
  });
  const list =
    labels.length === 1
      ? labels[0]
      : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1] ?? ''}`;
  return `${list ?? ''} removed: ${model} does not take ${names.length === 1 ? 'it' : 'them'}.`;
}

/**
 * The options one set has and another no longer has.
 *
 * @param from - The options before.
 * @param to - The options after.
 * @returns The names lost, in picker order.
 */
function lostOptions(from: AgentOptions, to: AgentOptions): AgentOptionName[] {
  return AGENT_OPTION_NAMES.filter((name) => from[name] !== undefined && to[name] === undefined);
}

/** What the hook remembers of the previous render. */
interface Seen {
  driver: AgentDriverId | undefined;
  model: string | null;
  kept: string;
  /** Options the last model change took away. */
  lost: AgentOptionName[];
}

/**
 * Keeps a form's agent options to what its model takes now, and says when
 * one was removed.
 *
 * @remarks
 * The one reconciliation of every form that creates a session. A draft
 * outlives the catalog it was made under: a model refresh, another account
 * or another model can take away an option that was on. The picker then no
 * longer shows its control, so the option could neither be turned off nor
 * sent (the server refuses it). The form shows and sends what this returns,
 * and shows `removedNote` until the next choice.
 *
 * @param agents - The agent row, from the current catalog.
 * @param draft - The form's agent, model and held options; undefined: no agent yet.
 * @returns The options the model takes, and the line to show.
 */
export function useDraftAgentOptions(
  agents: readonly AgentChoice[],
  draft: DraftAgent | undefined,
): DraftAgentOptions {
  const driver = draft?.driver;
  const model = draft?.model ?? null;
  const held = normalizeAgentOptions(draft?.agentOptions);
  const kept = draft === undefined ? {} : draftAgentOptions(agents, draft.driver, model, held);
  const key = JSON.stringify(kept);
  // What a model change took away: the picker already dropped it from the
  // draft, so it is read against the previous render.
  const [seen, setSeen] = useState<Seen>({ driver, model, kept: key, lost: [] });
  if (seen.driver !== driver || seen.model !== model || seen.kept !== key) {
    const changedModel = seen.driver === driver && seen.model !== model;
    setSeen({
      driver,
      model,
      kept: key,
      lost: changedModel ? lostOptions(JSON.parse(seen.kept) as AgentOptions, kept) : [],
    });
  }
  // What the catalog took away under the draft: still held, no longer offered.
  const stale = lostOptions(held, kept);
  const list: ModelList = agents.find((agent) => agent.id === driver)?.models ?? {
    state: 'unknown',
  };
  return {
    agentOptions: kept,
    removedNote: removedOptionsNote(
      stale.length > 0 ? stale : seen.lost,
      resolveModel(list, model).label,
    ),
  };
}
