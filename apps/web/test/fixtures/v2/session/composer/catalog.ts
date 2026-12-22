import {
  AttachmentRefSchema,
  DriverInfoSchema,
  type AgentEffort,
  type DriverInfo,
} from '@app/protocol';
import { fixtureId, fixtureTime } from '../../shared/ids.ts';

/** Effort levels of the sample models (SPEC.md's picker: Default, Low … Xhigh). */
const EFFORTS: AgentEffort[] = ['low', 'medium', 'high', 'xhigh'];

/** Every auto-compact window, as a model that takes them lists them. */
const WINDOWS = ['200k', '500k', '1m'] as const;

/** What an agent says of a model that takes no agent option (said, not left out). */
const NO_OPTIONS = { fastMode: false, ultracode: false, autoCompactWindows: [] };

/**
 * Drivers `GET /api/drivers` reports: every driver available, with the
 * models of SPEC.md's model picker (sample names, not real model ids), each
 * saying what it takes as a sign-in or refresh probe reads it.
 * Parsed, so `isDefault`, `supportedEfforts` and `modelsSource` take their
 * defaults where left out.
 */
export const drivers: DriverInfo[] = DriverInfoSchema.array().parse([
  {
    id: 'fake',
    available: true,
    reason: null,
    models: [{ id: 'scripted', label: 'Scripted', isDefault: true, supportedOptions: NO_OPTIONS }],
  },
  {
    id: 'claude-code',
    available: true,
    reason: null,
    models: [
      {
        id: 'fable-5.2',
        label: 'Fable 5.2',
        supportedEfforts: EFFORTS,
        supportedOptions: { fastMode: false, ultracode: true, autoCompactWindows: WINDOWS },
      },
      {
        id: 'opus-5.5',
        label: 'Opus 5.5',
        isDefault: true,
        supportedEfforts: EFFORTS,
        supportedOptions: { fastMode: true, ultracode: true, autoCompactWindows: WINDOWS },
      },
      {
        id: 'opus-5.5-1m',
        label: 'Opus 5.5 (1M context)',
        supportedEfforts: EFFORTS,
        supportedOptions: NO_OPTIONS,
      },
      {
        id: 'sonnet-5.5',
        label: 'Sonnet 5.5',
        supportedEfforts: EFFORTS,
        supportedOptions: NO_OPTIONS,
      },
    ],
  },
  {
    id: 'codex',
    available: true,
    reason: null,
    models: [
      // Codex's model list says for every model whether it has a fast mode.
      {
        id: 'gpt-6.2-astra',
        label: 'GPT-6.2-Astra',
        isDefault: true,
        supportedEfforts: EFFORTS,
        supportedOptions: { fastMode: false },
      },
      {
        id: 'gpt-6.2-sol',
        label: 'GPT-6.2-Sol',
        supportedEfforts: EFFORTS,
        supportedOptions: { fastMode: true },
      },
      {
        id: 'gpt-6.1-terra',
        label: 'GPT-6.1 Terra',
        supportedEfforts: EFFORTS,
        supportedOptions: { fastMode: false },
      },
      {
        id: 'gpt-6.1-sol',
        label: 'GPT-6.1-Sol',
        supportedEfforts: EFFORTS,
        supportedOptions: { fastMode: false },
      },
    ],
    modelsSource: 'reported',
  },
]);

/** Driver catalog with primary and secondary models and a newly reported primary model. */
export const refreshableDrivers = DriverInfoSchema.array().parse(
  drivers.map((driver) =>
    driver.id !== 'claude-code'
      ? driver
      : {
          ...driver,
          modelsSource: 'reported',
          modelsFetchedAt: fixtureTime(0),
          modelRefreshTargets: [
            { accountId: fixtureId(80, 1), label: 'Anthropic API key', organizationId: null },
          ],
          newModelExpirations: { 'fable-5.2': fixtureTime(1400) },
          models: [
            ...driver.models,
            // Outside Claude Code's picker: the window only, as its adapter offers.
            {
              id: 'opus-older',
              label: 'Opus 4.8',
              featured: false,
              supportedOptions: { fastMode: false, ultracode: false, autoCompactWindows: WINDOWS },
            },
            {
              id: 'sonnet-older',
              label: 'Sonnet 4.6',
              featured: false,
              supportedOptions: { fastMode: false, ultracode: false, autoCompactWindows: WINDOWS },
            },
          ],
        },
  ),
);

/**
 * The catalog of a user whose Claude Code account was never read from the
 * agent (no sign-in probe, no session yet): no model list at all for it.
 * The picker still offers what Claude Code can apply, from the driver's table.
 */
export const neverProbedDrivers = DriverInfoSchema.array().parse(
  drivers.map((driver) =>
    driver.id === 'claude-code' ? { ...driver, models: [], modelsSource: 'static' } : driver,
  ),
);

/**
 * A Claude Code catalog stored before the probe read each model's options:
 * the rows name their auto-compact windows only. What they do not say is
 * offered from the driver's table until the next refresh.
 */
export const olderCatalogDrivers = DriverInfoSchema.array().parse(
  drivers.map((driver) =>
    driver.id !== 'claude-code'
      ? driver
      : {
          ...driver,
          modelsSource: 'reported',
          models: driver.models.map(({ supportedOptions: _known, ...model }) => ({
            ...model,
            supportedOptions: { autoCompactWindows: WINDOWS },
          })),
        },
  ),
);

/** The same models with no providers usable by the current user. */
export const disconnectedDrivers = DriverInfoSchema.array().parse(
  drivers.map((driver) => ({ ...driver, available: false, reason: 'No connected account' })),
);

/**
 * What `POST /api/attachments` answers, whatever the bytes: the mock keeps no
 * state and does not read the upload.
 */
export const uploadedAttachment = AttachmentRefSchema.parse({
  id: fixtureId(6, 2),
  name: 'capture-uart.txt',
  mediaType: 'text/plain',
  size: 2_048,
  sha256: '5f2b9c0e1d3a4b6c8e7f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d',
});
