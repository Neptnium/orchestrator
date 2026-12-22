import {
  type InstallationSettingArea,
  type InstallationSettingKey,
  type InstallationSettingSource,
  INSTALLATION_SETTING_AREAS,
  defaultInstallationSettings,
} from '@app/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config/config.js';
import type { Db } from '../db/database.js';
import { planEnvironmentImport, runEnvironmentImport } from './environment-import.js';

type Row = { value: unknown; source: InstallationSettingSource };

function plan(
  environment: Partial<ReturnType<typeof defaultInstallationSettings>>,
  rows: Partial<Record<InstallationSettingKey, Row>> = {},
  served: InstallationSettingArea[] = [],
  imported: InstallationSettingArea[] = [],
) {
  return planEnvironmentImport({
    environment: { ...defaultInstallationSettings(), ...environment },
    stored: new Map(Object.entries(rows) as [InstallationSettingKey, Row][]),
    served: new Set(served),
    imported: new Set(imported),
  });
}

const NOTHING = { writes: [], deletes: [], ignored: [], invalid: [], completed: [] };

describe('planEnvironmentImport', () => {
  it('stores nothing for an environment at its defaults', () => {
    expect(plan({})).toEqual(NOTHING);
    expect(plan({}, {}, [...INSTALLATION_SETTING_AREAS])).toEqual({
      ...NOTHING,
      completed: [...INSTALLATION_SETTING_AREAS],
    });
  });

  describe('while the area still reads the configuration', () => {
    it('copies a value that differs from the default', () => {
      expect(plan({ 'sandboxes.defaultCpus': 4 })).toEqual({
        ...NOTHING,
        writes: [{ key: 'sandboxes.defaultCpus', value: 4, source: 'environment' }],
      });
    });

    it('leaves a copy that is up to date', () => {
      const rows = { 'sandboxes.defaultCpus': { value: 4, source: 'environment' as const } };
      expect(plan({ 'sandboxes.defaultCpus': 4 }, rows)).toEqual(NOTHING);
    });

    it('follows the variable when it changes', () => {
      const rows = { 'sandboxes.defaultCpus': { value: 4, source: 'environment' as const } };
      expect(plan({ 'sandboxes.defaultCpus': 6 }, rows).writes).toEqual([
        { key: 'sandboxes.defaultCpus', value: 6, source: 'environment' },
      ]);
    });

    it('removes the copy of a variable that is back to its default', () => {
      const rows = { 'sandboxes.defaultCpus': { value: 4, source: 'environment' as const } };
      expect(plan({}, rows)).toEqual({ ...NOTHING, deletes: ['sandboxes.defaultCpus'] });
    });

    it('compares objects whatever the order of their keys', () => {
      const rows = {
        'sandboxes.resourceMax': {
          value: { memoryBytes: 8 * 1024 ** 3, cpus: 8 },
          source: 'environment' as const,
        },
      };
      const environment = { 'sandboxes.resourceMax': { cpus: 8, memoryBytes: 8 * 1024 ** 3 } };
      expect(plan(environment, rows)).toEqual(NOTHING);
    });

    it('never touches a value saved in the app or imported for good, and says nothing', () => {
      for (const source of ['user', 'imported'] as const) {
        const rows = { 'sandboxes.defaultCpus': { value: 8, source } };
        expect(plan({ 'sandboxes.defaultCpus': 4 }, rows)).toEqual(NOTHING);
        expect(plan({}, rows)).toEqual(NOTHING);
      }
    });
  });

  describe('once the area is read from the store', () => {
    const served: InstallationSettingArea[] = ['sandboxes'];

    it('takes the copy for good, with the value the variable has now', () => {
      const rows = { 'sandboxes.defaultCpus': { value: 4, source: 'environment' as const } };
      expect(plan({ 'sandboxes.defaultCpus': 4 }, rows, served).writes).toEqual([
        { key: 'sandboxes.defaultCpus', value: 4, source: 'imported' },
      ]);
      expect(plan({ 'sandboxes.defaultCpus': 6 }, rows, served).writes).toEqual([
        { key: 'sandboxes.defaultCpus', value: 6, source: 'imported' },
      ]);
    });

    it('imports a variable that was never copied', () => {
      expect(plan({ 'sandboxes.maxRunning': 12 }, {}, served).writes).toEqual([
        { key: 'sandboxes.maxRunning', value: 12, source: 'imported' },
      ]);
    });

    it('removes a copy whose variable went back to its default before the import', () => {
      const rows = { 'sandboxes.defaultCpus': { value: 4, source: 'environment' as const } };
      expect(plan({}, rows, served)).toEqual({
        ...NOTHING,
        deletes: ['sandboxes.defaultCpus'],
        completed: served,
      });
    });

    it('imports once: an imported value is settled', () => {
      const rows = { 'sandboxes.defaultCpus': { value: 4, source: 'imported' as const } };
      expect(plan({ 'sandboxes.defaultCpus': 4 }, rows, served, served)).toEqual(NOTHING);
    });

    it('marks the area imported the first time, even when every value is a default', () => {
      expect(plan({}, {}, served)).toEqual({ ...NOTHING, completed: ['sandboxes'] });
      expect(plan({}, {}, served, served)).toEqual(NOTHING);
    });

    it('imports nothing more once the area is marked: a variable set later is ignored', () => {
      // The area moved while the variable was at its default, or the
      // imported value was reset in the app: the variable must not come back.
      expect(plan({ 'sandboxes.defaultCpus': 4 }, {}, served, served)).toEqual({
        ...NOTHING,
        ignored: ['sandboxes.defaultCpus'],
      });
    });

    it('writes nothing for a moved area when a build that reads the configuration starts', () => {
      // A rollback: the area is marked, this build does not read the store.
      // Copying the variable again would bring it back at the next move.
      expect(plan({ 'sandboxes.defaultCpus': 4 }, {}, [], ['sandboxes'])).toEqual(NOTHING);
      const reset = { 'sandboxes.maxRunning': { value: 9, source: 'user' as const } };
      expect(plan({ 'sandboxes.defaultCpus': 4 }, reset, [], ['sandboxes'])).toEqual(NOTHING);
      // Whatever row a moved area holds is the store's: never removed either.
      const stale = { 'sandboxes.defaultCpus': { value: 4, source: 'environment' as const } };
      expect(plan({}, stale, [], ['sandboxes'])).toEqual(NOTHING);
      expect(plan({ 'sandboxes.defaultCpus': 6 }, stale, ['sandboxes'], ['sandboxes'])).toEqual({
        ...NOTHING,
        ignored: ['sandboxes.defaultCpus'],
      });
    });

    it('ignores a variable that says otherwise than the stored value, and reports it', () => {
      for (const source of ['user', 'imported'] as const) {
        const rows = { 'sandboxes.defaultCpus': { value: 8, source } };
        expect(plan({ 'sandboxes.defaultCpus': 4 }, rows, served, served)).toEqual({
          ...NOTHING,
          ignored: ['sandboxes.defaultCpus'],
        });
      }
    });

    it('does not report a variable at its default: it may simply be unset', () => {
      const rows = { 'sandboxes.defaultCpus': { value: 8, source: 'user' as const } };
      expect(plan({}, rows, served, served)).toEqual(NOTHING);
    });

    it('keeps mirroring the areas that are not served yet', () => {
      const result = plan({ 'sandboxes.defaultCpus': 4, 'signIn.sessionHours': 12 }, {}, served);
      expect(result.writes).toEqual([
        { key: 'signIn.sessionHours', value: 12, source: 'environment' },
        { key: 'sandboxes.defaultCpus', value: 4, source: 'imported' },
      ]);
    });
  });

  it('leaves alone a value the setting refuses and reports it', () => {
    const rows = { 'sandboxes.defaultCpus': { value: 4, source: 'environment' as const } };
    expect(plan({ 'sandboxes.defaultCpus': -1 }, rows)).toEqual({
      ...NOTHING,
      invalid: ['sandboxes.defaultCpus'],
    });
  });
});

describe('runEnvironmentImport', () => {
  it('logs a failure and resolves, so the server still starts', async () => {
    const failing = {
      transaction: () => ({ execute: () => Promise.reject(new Error('connection refused')) }),
    } as unknown as Db;
    const config = (await import('../config/config.js')).loadConfig({
      ORCH_DATABASE_URL: 'postgres://unused',
    });
    const logger = { info: vi.fn(), warn: vi.fn() };
    await expect(runEnvironmentImport(failing, config satisfies AppConfig, logger)).resolves.toBe(
      null,
    );
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn.mock.calls[0]?.[0]).toMatch(/the environment stays in effect/);
    expect(logger.warn.mock.calls[0]?.[1]).toEqual({ error: 'connection refused' });
  });
});
