import {
  AGENT_DRIVER_LABELS,
  AGENT_EFFORT_LABELS,
  AGENT_EFFORTS,
  APPROVAL_MODE_INFO,
  APPROVAL_MODES,
  approvalModeDescription,
  DEFAULT_SETTING_LABEL,
  NEW_SESSION_APPROVAL_MODE,
  resolveSessionAgent,
  type AgentDriverId,
  type AgentEffort,
  type AgentModel,
  type AgentSettingProblem,
  type ApprovalMode,
  type DriverInfo,
  type RoleAgent,
} from '@app/protocol';

/*
 * What the Agents tab offers for a role, from the driver catalog
 * (`GET /api/drivers`, docs/protocol.md "Driver catalog"), and what a
 * choice changes. No model or effort is written here: the catalog is the
 * only source, and the reset rules are the protocol's `resolveSessionAgent`.
 */

/** Menu value of "Default" (a null model or effort); never a model id, which is not empty. */
export const DEFAULT_CHOICE = '';

/** An entry of a picker. */
export interface Choice {
  /** Value (a driver id, model id, effort, mode, or {@link DEFAULT_CHOICE}). */
  value: string;
  /** Visible text. */
  label: string;
  /** One line under the label. */
  description?: string;
  /** Shown dimmed and not selectable (a driver this server cannot run). */
  disabled?: boolean;
}

/**
 * The model a role's model choice runs: the one it names, or the driver's
 * default for "Default".
 *
 * @param driver - The driver's catalog entry, if listed.
 * @param model - The chosen model, or null.
 * @returns The catalog entry, or undefined when the catalog does not list it.
 */
export function listedModel(
  driver: DriverInfo | undefined,
  model: string | null,
): AgentModel | undefined {
  const models = driver?.models ?? [];
  return model === null
    ? models.find((entry) => entry.isDefault)
    : models.find((entry) => entry.id === model);
}

/**
 * Entries of the driver picker: every driver of the catalog, those the
 * server cannot run disabled with the reason, and the current one when the
 * catalog does not list it.
 *
 * @param drivers - The catalog, or undefined while it loads.
 * @param current - The role's selected driver, if any.
 * @returns The entries.
 */
export function driverChoices(
  drivers: readonly DriverInfo[] | undefined,
  current: RoleAgent['driver'] | undefined,
): Choice[] {
  const choices: Choice[] = (drivers ?? []).map((driver) => ({
    value: driver.id,
    label: AGENT_DRIVER_LABELS[driver.id],
    description: driver.available ? undefined : (driver.reason ?? 'Not available on this server'),
    disabled: !driver.available && driver.id !== current,
  }));
  if (current !== undefined && !choices.some((choice) => choice.value === current)) {
    choices.push({
      value: current,
      label: AGENT_DRIVER_LABELS[current],
      description: 'Not available on this server',
    });
  }
  return choices;
}

/**
 * Entries of the model picker: "Default" (naming the driver's default model
 * when the catalog knows it), the catalog's models, and the current model
 * when the catalog does not list it.
 *
 * @param driver - The driver's catalog entry, if listed.
 * @param current - The role's model, or null.
 * @returns The entries.
 */
export function modelChoices(driver: DriverInfo | undefined, current: string | null): Choice[] {
  const fallback = listedModel(driver, null);
  const choices: Choice[] = [
    {
      value: DEFAULT_CHOICE,
      label: DEFAULT_SETTING_LABEL,
      description: fallback === undefined ? "The agent's own default" : fallback.label,
    },
    ...(driver?.models ?? []).map((model) => ({ value: model.id, label: model.label })),
  ];
  if (current !== null && !choices.some((choice) => choice.value === current)) {
    choices.push({
      value: current,
      label: current,
      description:
        driver?.modelsSource === 'reported'
          ? 'Not in the list the agent reported'
          : 'Not in the built-in list',
    });
  }
  return choices;
}

/**
 * Efforts a model accepts: those the catalog lists for it (for "Default",
 * for the driver's default model), or every level when the catalog does not
 * list the model.
 *
 * @param driver - The driver's catalog entry, if listed.
 * @param model - The role's model, or null.
 * @returns The efforts, in `AGENT_EFFORTS` order.
 */
export function supportedEfforts(
  driver: DriverInfo | undefined,
  model: string | null,
): AgentEffort[] {
  const listed = listedModel(driver, model);
  return listed === undefined ? [...AGENT_EFFORTS] : [...listed.supportedEfforts];
}

/**
 * Entries of the effort picker: "Default", the efforts the model accepts,
 * and the current effort when it is not among them.
 *
 * @param driver - The driver's catalog entry, if listed.
 * @param model - The role's model, or null.
 * @param current - The role's effort, or null.
 * @returns The entries.
 */
export function effortChoices(
  driver: DriverInfo | undefined,
  model: string | null,
  current: AgentEffort | null,
): Choice[] {
  const efforts = supportedEfforts(driver, model);
  const choices: Choice[] = [
    { value: DEFAULT_CHOICE, label: DEFAULT_SETTING_LABEL },
    ...efforts.map((effort) => ({ value: effort, label: AGENT_EFFORT_LABELS[effort] })),
  ];
  if (current !== null && !efforts.includes(current)) {
    choices.push({
      value: current,
      label: AGENT_EFFORT_LABELS[current],
      description: 'Not supported by this model',
    });
  }
  return choices;
}

/**
 * Entries of the approval picker, with the composer's labels and
 * descriptions: the default of a new session marked, and in Auto who
 * decides for the agent.
 *
 * @param driver - The role's agent.
 * @returns The entries.
 */
export function approvalChoices(driver: AgentDriverId): readonly Choice[] {
  return APPROVAL_MODES.map((mode) => ({
    value: mode,
    label:
      mode === NEW_SESSION_APPROVAL_MODE
        ? `${APPROVAL_MODE_INFO[mode].label} (default)`
        : APPROVAL_MODE_INFO[mode].label,
    description: approvalModeDescription(mode, driver),
  }));
}

/**
 * The role's agent after a driver is chosen: model and effort reset unless
 * the driver stays, as `resolveSessionAgent` resolves a new session.
 *
 * @param agent - The role's agent.
 * @param driver - The chosen driver.
 * @returns The new agent.
 */
export function chooseDriver(agent: RoleAgent, driver: RoleAgent['driver']): RoleAgent {
  return resolveSessionAgent({ driver }, agent);
}

/**
 * The role's agent after a model is chosen: the effort resets unless the
 * model stays.
 *
 * @param agent - The role's agent.
 * @param model - The chosen model, or null for "Default".
 * @returns The new agent.
 */
export function chooseModel(agent: RoleAgent, model: string | null): RoleAgent {
  return resolveSessionAgent({ driver: agent.driver, model }, agent);
}

/**
 * The role's agent after an effort is chosen.
 *
 * @param agent - The role's agent.
 * @param effort - The chosen effort, or null for "Default".
 * @returns The new agent.
 */
export function chooseEffort(agent: RoleAgent, effort: AgentEffort | null): RoleAgent {
  return { ...agent, effort };
}

/**
 * The role's agent after an approval mode is chosen.
 *
 * @param agent - The role's agent.
 * @param approvalMode - The chosen mode.
 * @returns The new agent.
 */
export function chooseApproval(agent: RoleAgent, approvalMode: ApprovalMode): RoleAgent {
  return { ...agent, approvalMode };
}

/**
 * Explains a problem of an agent setting on the field it names.
 *
 * @param problem - The problem (from `checkAgentSettings` or the server's 422).
 * @param agent - The agent it concerns.
 * @param drivers - The catalog, for names and reasons.
 * @returns The message.
 */
export function problemMessage(
  problem: AgentSettingProblem,
  agent: RoleAgent,
  drivers: readonly DriverInfo[] | undefined,
): string {
  const driver = drivers?.find((entry) => entry.id === agent.driver);
  const driverLabel = AGENT_DRIVER_LABELS[agent.driver];
  switch (problem.code) {
    case 'driver_unavailable':
      return `${driverLabel} is not available on this server${
        driver?.reason === null || driver?.reason === undefined ? '' : `: ${driver.reason}`
      }.`;
    case 'unknown_model':
      return `${driverLabel} did not report this model.`;
    case 'unsupported_effort': {
      const model = listedModel(driver, agent.model)?.label ?? 'This model';
      const effort = agent.effort === null ? 'this' : AGENT_EFFORT_LABELS[agent.effort];
      return `${model} does not support ${effort} effort.`;
    }
  }
}
