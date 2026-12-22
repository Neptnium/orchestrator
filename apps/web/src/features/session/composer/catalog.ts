import {
  AGENT_DRIVER_LABELS,
  AGENT_EFFORT_LABELS,
  agentOptionsForModel,
  completeModelOptions,
  DEFAULT_SETTING_LABEL,
  type AgentDriverId,
  type AgentEffort,
  type AgentModel,
  type AgentOptions,
  type DriverInfo,
  type SessionEvent,
} from '@app/protocol';

/*
 * What the model picker lists, derived from the API only (docs/protocol.md,
 * "Driver catalog"): the models a running session reported (`agent.models`),
 * else the server's catalog (`GET /api/drivers`: the last reported list, or
 * its static fallback). No model name is written in the app.
 */

/** The models a running session reported for its driver (an `agent.models` event). */
export interface ModelReport {
  /** Driver that reported them. */
  driver: AgentDriverId;
  /** The models, in the driver's order. */
  models: AgentModel[];
  /** Model the session runs now, if the driver said. */
  currentModelId: string | null;
  /** When the session reported its models. */
  reportedAt?: string;
}

/**
 * Finds the last model list a session's driver reported.
 *
 * @param events - The session's events, in seq order.
 * @param driver - The session's driver.
 * @returns The last non-empty report for that driver, or null.
 */
export function latestModelReport(
  events: readonly SessionEvent[],
  driver: AgentDriverId,
): ModelReport | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'agent.models' || event.payload.driver !== driver) continue;
    if (event.payload.models.length === 0) continue;
    return { ...event.payload, reportedAt: event.ts };
  }
  return null;
}

/** Where a known model list comes from: this session's report, or the catalog's list. */
export type ModelListOrigin = 'session' | 'reported' | 'static';

/** The model list of one driver, as the picker shows it. */
export type ModelList =
  | {
      /** The catalog is still loading. */
      state: 'loading';
    }
  | {
      /** The catalog could not be loaded. */
      state: 'error';
    }
  | {
      /** Nothing reported yet and no static list: "not known yet". */
      state: 'unknown';
    }
  | {
      /** A list to choose from. */
      state: 'known';
      /** The models, in the driver's order. */
      models: AgentModel[];
      /** Where they come from. */
      origin: ModelListOrigin;
      /** Model the session runs now, when a session reported it. */
      currentModelId: string | null;
    };

/** State of the catalog query (`GET /api/drivers`). */
export interface CatalogState {
  /** The drivers, once loaded. */
  drivers: readonly DriverInfo[] | undefined;
  /** Whether the query failed (and has no data). */
  failed: boolean;
}

/**
 * The model list of a driver: the session's own report first, then the
 * catalog's list (reported or static), else "unknown".
 *
 * @param driver - Driver.
 * @param catalog - Catalog query state.
 * @param report - The session's last report for this driver, if any.
 * @returns The list.
 */
export function modelListFor(
  driver: AgentDriverId,
  catalog: CatalogState,
  report: ModelReport | null,
): ModelList {
  const info = catalog.drivers?.find((candidate) => candidate.id === driver);
  if (info?.explicitModelRequired === true) {
    return { state: 'known', models: info.models, origin: info.modelsSource, currentModelId: null };
  }
  if (report !== null && report.driver === driver && report.models.length > 0) {
    if (
      info?.modelsFetchedAt !== undefined &&
      report.reportedAt !== undefined &&
      Date.parse(info.modelsFetchedAt) > Date.parse(report.reportedAt) &&
      info.models.length > 0
    ) {
      return {
        state: 'known',
        origin: info.modelsSource,
        currentModelId: report.currentModelId,
        models: info.models.map((model) =>
          completedModel(
            model,
            report.models.find(({ id }) => id === model.id),
          ),
        ),
      };
    }
    return {
      state: 'known',
      models: [
        ...report.models.map((model) =>
          completedModel(
            model,
            info?.models.find(({ id }) => id === model.id),
          ),
        ),
        ...(info?.models.filter(
          (model) => model.featured === false && !report.models.some(({ id }) => id === model.id),
        ) ?? []),
      ],
      origin: 'session',
      currentModelId: report.currentModelId,
    };
  }
  if (catalog.drivers === undefined) return { state: catalog.failed ? 'error' : 'loading' };
  if (info === undefined || info.models.length === 0) return { state: 'unknown' };
  return { state: 'known', models: info.models, origin: info.modelsSource, currentModelId: null };
}

/**
 * A model's entry, completed by another entry of the same model: the efforts
 * and the agent options the first does not name are the second's.
 *
 * @remarks
 * A running session reports the fast mode and Ultracode of the models it
 * selected only; the account's catalog (its refresh probe) knows
 * every model. Together they give a running session the options the form
 * that created it showed.
 *
 * @param model - The entry that wins.
 * @param other - The other list's entry of the same model, if it has one.
 * @returns The completed entry.
 */
function completedModel(model: AgentModel, other: AgentModel | undefined): AgentModel {
  if (other === undefined) return model;
  const supportedOptions = completeModelOptions(model.supportedOptions, other.supportedOptions);
  return {
    ...model,
    supportedEfforts:
      model.supportedEfforts.length > 0 ? model.supportedEfforts : other.supportedEfforts,
    ...(supportedOptions === undefined ? {} : { supportedOptions }),
  };
}

/** An agent of the picker's agent row. */
export interface AgentChoice {
  /** Driver id. */
  id: AgentDriverId;
  /** Name shown in the tooltip and the search. */
  label: string;
  /** Why it cannot be chosen, or null when it can. */
  disabledReason: string | null;
  /** Whether the catalog offers this driver, when loaded. */
  available?: boolean;
  /** Whether this is the driver fixed to the running session. */
  lockedToSession?: boolean;
  /** Its models. */
  models: ModelList;
  /** Whether the driver needs an explicit model under policy. */
  explicitModelRequired?: boolean;
  /** Accounts used by this driver's catalog, when refresh is available. */
  refreshTargets?: DriverInfo['modelRefreshTargets'];
  /** Expiration of each model's New badge. */
  newModelExpirations?: DriverInfo['newModelExpirations'];
}

/** Reason shown on another agent's tile in a running session. */
export const LOCKED_DRIVER_REASON =
  'The agent cannot change in a running session. Start a new task to use it.';

/** Options of {@link agentChoices}. */
export interface AgentChoicesOptions {
  /** Catalog query state. */
  catalog: CatalogState;
  /** Running session: its driver is the only one that can be chosen. */
  lockedDriver?: AgentDriverId;
  /** A driver listed even before the catalog answers (the current choice of a form). */
  include?: AgentDriverId;
  /** The session's last model report, if any. */
  report?: ModelReport | null;
}

/**
 * The agents of the picker's agent row, in catalog order: every driver the
 * server knows. In a running session the other drivers are disabled (the
 * driver cannot change); otherwise unavailable drivers are, with the server's
 * reason. While the catalog loads, only the locked (or included) driver is
 * listed.
 *
 * @param options - Catalog, locked driver and model report.
 * @returns The choices.
 */
export function agentChoices({
  catalog,
  lockedDriver,
  include,
  report = null,
}: AgentChoicesOptions): AgentChoice[] {
  const known = catalog.drivers ?? [];
  const ids = known.map((driver) => driver.id);
  const always = lockedDriver ?? include;
  if (always !== undefined && !ids.includes(always)) ids.unshift(always);
  return ids.map((id): AgentChoice => {
    const info = known.find((driver) => driver.id === id);
    let disabledReason: string | null = null;
    if (lockedDriver !== undefined && id !== lockedDriver) disabledReason = LOCKED_DRIVER_REASON;
    else if (
      info !== undefined &&
      !info.available &&
      (lockedDriver === undefined || info.explicitModelRequired === true)
    ) {
      disabledReason =
        info.explicitModelRequired === true && info.reason !== null
          ? info.reason
          : `Not configured on this server${info.reason === null ? '' : `: ${info.reason}`}`;
    }
    return {
      id,
      label: AGENT_DRIVER_LABELS[id],
      disabledReason,
      available: catalog.drivers === undefined ? undefined : (info?.available ?? false),
      lockedToSession: id === lockedDriver,
      models: modelListFor(id, catalog, id === lockedDriver ? report : null),
      explicitModelRequired: info?.explicitModelRequired,
      refreshTargets: info?.modelRefreshTargets,
      newModelExpirations: info?.newModelExpirations,
    };
  });
}

/**
 * Hides unavailable drivers from a chat's provider row and model search.
 * The running session's fixed driver can still use its reported models.
 * @param agents - Catalog choices, including the current driver while the catalog loads.
 * @returns Offered choices and the fixed driver, in their original order.
 */
export function connectedAgentChoices(agents: readonly AgentChoice[]): AgentChoice[] {
  return agents.filter((agent) => agent.lockedToSession === true || agent.available !== false);
}

/**
 * Starts a provider on its default model, or its first allowed explicit model.
 * @param agent - The selected provider.
 * @returns The provider's initial model id, if a policy requires one.
 */
export function initialModelId(agent: AgentChoice): string | null {
  return agent.explicitModelRequired === true && agent.models.state === 'known'
    ? (agent.models.models[0]?.id ?? null)
    : null;
}

/**
 * The model a `null` choice runs: the one the session reported as current,
 * else the catalog's default.
 *
 * @param list - A known model list.
 * @returns The model, or undefined when the list does not say.
 */
export function defaultModelOf(
  list: Extract<ModelList, { state: 'known' }>,
): AgentModel | undefined {
  const current =
    list.currentModelId === null
      ? undefined
      : list.models.find((model) => model.id === list.currentModelId);
  return current ?? list.models.find((model) => model.isDefault);
}

/** A model choice resolved against a list. */
export interface ResolvedModel {
  /** The model, when the list has it. */
  model: AgentModel | undefined;
  /** What the pill shows: its label, the raw id of an unlisted model, or "Default model". */
  label: string;
}

/** Pill label of a `null` model when the list does not name the default. */
export const DEFAULT_MODEL_LABEL = `${DEFAULT_SETTING_LABEL} model`;

/**
 * Resolves the session's model setting against a list.
 *
 * @param list - The driver's model list.
 * @param modelId - The setting; null: the driver's default.
 * @returns The model and its label.
 */
export function resolveModel(list: ModelList, modelId: string | null): ResolvedModel {
  if (list.state !== 'known') {
    return { model: undefined, label: modelId ?? DEFAULT_MODEL_LABEL };
  }
  const model =
    modelId === null ? defaultModelOf(list) : list.models.find((entry) => entry.id === modelId);
  return { model, label: model?.label ?? modelId ?? DEFAULT_MODEL_LABEL };
}

/**
 * Whether a model row is the selected one: the model's id, or for a `null`
 * setting the model the default resolves to.
 *
 * @param list - The model's list.
 * @param modelId - The setting.
 * @param model - The row.
 * @returns True when the row is selected.
 */
export function isSelectedModel(
  list: Extract<ModelList, { state: 'known' }>,
  modelId: string | null,
  model: AgentModel,
): boolean {
  return modelId === null ? defaultModelOf(list)?.id === model.id : model.id === modelId;
}

/**
 * Label of an effort setting.
 *
 * @param effort - The setting; null: the default.
 * @returns "Default", "Low", … "Xhigh".
 */
export function effortLabel(effort: AgentEffort | null): string {
  return effort === null ? DEFAULT_SETTING_LABEL : AGENT_EFFORT_LABELS[effort];
}

/**
 * Keeps an effort only when the model accepts it, so a model change never
 * carries an effort the new model refuses.
 *
 * @param effort - Current effort.
 * @param model - The new model, if known.
 * @returns The effort, or null (default).
 */
export function effortFor(
  effort: AgentEffort | null,
  model: AgentModel | undefined,
): AgentEffort | null {
  if (effort === null || model === undefined) return null;
  return model.supportedEfforts.includes(effort) ? effort : null;
}

/**
 * The agent options a form that creates a session holds, kept to what the
 * catalog offers now for its model.
 *
 * @remarks
 * A draft outlives the catalog it was made from: a model refresh, or another
 * account, can say that the model lacks an option the user had turned on. The
 * picker then no longer shows its control, so the option could neither be
 * turned off nor sent (the server refuses it). Every form reads its options
 * through this, at each render: what it shows and what it sends follow the
 * catalog.
 *
 * @param agents - The agent row, from the current catalog.
 * @param driver - The form's agent.
 * @param model - The form's model; null: the driver's default.
 * @param options - The options the form holds.
 * @returns Those the model still takes.
 */
export function draftAgentOptions(
  agents: readonly AgentChoice[],
  driver: AgentDriverId,
  model: string | null,
  options: AgentOptions | undefined,
): AgentOptions {
  const list = agents.find((agent) => agent.id === driver)?.models ?? { state: 'unknown' };
  return agentOptionsForModel(driver, resolveModel(list, model).model, options);
}

/** A model row of the picker, with the agent it belongs to. */
export interface ModelMatch {
  /** Agent of the model. */
  agent: AgentChoice;
  /** The model. */
  model: AgentModel;
}

/**
 * The model rows the picker shows: the selected agent's models without a
 * query; with one, the models of every agent that can be chosen whose label
 * or id contains it (all of an agent's models when its name does).
 *
 * @param agents - The agent row.
 * @param selected - The selected agent.
 * @param query - Search text.
 * @returns The rows, agents in row order.
 */
export function searchModels(
  agents: readonly AgentChoice[],
  selected: AgentDriverId,
  query: string,
): ModelMatch[] {
  const needle = query.trim().toLocaleLowerCase();
  const rows: ModelMatch[] = [];
  for (const agent of agents) {
    if (agent.models.state !== 'known') continue;
    if (needle === '' ? agent.id !== selected : agent.disabledReason !== null) continue;
    const agentMatches = needle !== '' && agent.label.toLocaleLowerCase().includes(needle);
    for (const model of agent.models.models) {
      const matches =
        needle === '' ||
        agentMatches ||
        model.label.toLocaleLowerCase().includes(needle) ||
        model.id.toLocaleLowerCase().includes(needle);
      if (matches) rows.push({ agent, model });
    }
  }
  return rows;
}
