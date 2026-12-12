import { DriverInfoSchema, type RoleAgent } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { drivers } from '../../../test/fixtures/v2/session/composer/catalog.ts';
import {
  chooseDriver,
  chooseEffort,
  chooseModel,
  DEFAULT_CHOICE,
  driverChoices,
  effortChoices,
  modelChoices,
  problemMessage,
} from './agent-choices';

/** The worker agent of the sample project. */
const worker: RoleAgent = {
  driver: 'claude-code',
  model: 'opus-5.5-1m',
  effort: 'high',
  approvalMode: 'auto',
};

/** The catalog entry of a driver of the shared catalog. */
const claude = drivers.find((driver) => driver.id === 'claude-code');
const codex = drivers.find((driver) => driver.id === 'codex');

describe('agent reset rules', () => {
  it('resets model and effort when the driver changes, and keeps the approval mode', () => {
    expect(chooseDriver(worker, 'codex')).toEqual({
      driver: 'codex',
      model: null,
      effort: null,
      approvalMode: 'auto',
    });
    expect(chooseDriver(worker, 'claude-code')).toEqual(worker);
  });

  it('resets the effort when the model changes, and keeps it otherwise', () => {
    expect(chooseModel(worker, 'sonnet-5.5')).toEqual({
      ...worker,
      model: 'sonnet-5.5',
      effort: null,
    });
    expect(chooseModel(worker, 'opus-5.5-1m')).toEqual(worker);
    expect(chooseModel(worker, null)).toEqual({ ...worker, model: null, effort: null });
  });

  it('takes "Default" as a real choice (null)', () => {
    expect(chooseEffort(worker, null)).toEqual({ ...worker, effort: null });
  });
});

describe('choices from the driver catalog', () => {
  it('names the default model under "Default" and lists the catalog', () => {
    const choices = modelChoices(claude, 'opus-5.5-1m');
    expect(choices[0]).toEqual({
      value: DEFAULT_CHOICE,
      label: 'Default',
      description: 'Opus 5.5',
    });
    expect(choices.slice(1).map((choice) => choice.label)).toEqual([
      'Fable 5.2',
      'Opus 5.5',
      'Opus 5.5 (1M context)',
      'Sonnet 5.5',
    ]);
  });

  it('keeps a model the catalog does not list, saying which list it is missing from', () => {
    expect(modelChoices(claude, 'opus-4').at(-1)).toMatchObject({
      value: 'opus-4',
      description: 'Not in the built-in list',
    });
    expect(modelChoices(codex, 'gpt-5').at(-1)).toMatchObject({
      value: 'gpt-5',
      description: 'Not in the list the agent reported',
    });
  });

  it('offers the efforts of the model, or of the default model for "Default"', () => {
    const limited = DriverInfoSchema.parse({
      id: 'codex',
      available: true,
      reason: null,
      models: [
        { id: 'small', label: 'Small', isDefault: true, supportedEfforts: ['low'] },
        { id: 'none', label: 'None', supportedEfforts: [] },
      ],
    });
    expect(effortChoices(limited, null, null).map((choice) => choice.value)).toEqual(['', 'low']);
    expect(effortChoices(limited, 'none', null).map((choice) => choice.value)).toEqual(['']);
    expect(effortChoices(limited, 'none', 'high').at(-1)).toMatchObject({
      value: 'high',
      description: 'Not supported by this model',
    });
    // A model the catalog does not list may take any effort.
    expect(effortChoices(limited, 'unknown', null)).toHaveLength(5);
  });

  it('disables drivers the server cannot run, with the reason', () => {
    const offline = DriverInfoSchema.array().parse([
      { id: 'claude-code', available: false, reason: 'No credentials configured' },
      { id: 'codex', available: true, reason: null },
    ]);
    expect(driverChoices(offline, 'codex')).toEqual([
      {
        value: 'claude-code',
        label: 'Claude Code',
        description: 'No credentials configured',
        disabled: true,
      },
      { value: 'codex', label: 'Codex', description: undefined, disabled: false },
    ]);
    expect(driverChoices(undefined, 'fake')).toEqual([
      { value: 'fake', label: 'Fake agent', description: 'Not available on this server' },
    ]);
  });

  it('explains each problem on its field', () => {
    expect(
      problemMessage({ role: 'worker', field: 'model', code: 'unknown_model' }, worker, drivers),
    ).toBe('Claude Code did not report this model.');
    expect(
      problemMessage(
        { role: 'worker', field: 'effort', code: 'unsupported_effort' },
        worker,
        drivers,
      ),
    ).toBe('Opus 5.5 (1M context) does not support High effort.');
    expect(
      problemMessage({ role: 'worker', field: 'driver', code: 'driver_unavailable' }, worker, []),
    ).toBe('Claude Code is not available on this server.');
  });
});
